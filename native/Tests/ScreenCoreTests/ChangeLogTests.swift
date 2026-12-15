import XCTest
@testable import ScreenCore

final class ChangeLogTests: XCTestCase {
  /// A clock the test moves.
  final class Clock { var t: TimeInterval = 100 }

  /// A log whose numbers go up by one, so a test can name them: its first window's log begins at 1000, and that
  /// window's entries are 1001, 1002 and so on.
  func makeLog(first: Int = 999, ring: Int = ChangeLog.ringSize, clock: Clock = Clock()) -> ChangeLog {
    ChangeLog(firstSeq: first, stride: 1, ringSize: ring, settle: 0, monotonic: { clock.t },
              wall: { Date(timeIntervalSince1970: 1_700_000_000 + clock.t) })
  }
  func note(_ kind: ChangeKind, element: Int? = nil, source: ChangeSource = .notify) -> ChangeNote {
    ChangeNote(kind: kind, source: source, element: element)
  }
  func refusal(_ body: () throws -> Void, file: StaticString = #filePath, line: UInt = #line) -> ScreenError? {
    do { try body(); XCTFail("expected a refusal", file: file, line: line); return nil } catch { return error as? ScreenError }
  }

  /// What the live observers are replaced with: it records what it was asked and can send an app nothing.
  final class FakeSource: ChangeObserving {
    var calls: [String] = []
    var answer: ChangeLog.Notify = .on
    func attach(pid: Int32) -> ChangeLog.Notify { calls.append("attach \(pid)"); return answer }
    func observe(window: UInt32, pid: Int32) { calls.append("observe \(window) of \(pid)") }
    func ignore(window: UInt32, pid: Int32) { calls.append("ignore \(window) of \(pid)") }
    func detach(pid: Int32) { calls.append("detach \(pid)") }
  }

  // MARK: sequence numbers and cursors

  func testEntriesAreNumberedInOrderAndReadAfterACursor() throws {
    let log = makeLog()
    XCTAssertTrue(log.begin(window: 7, pid: 1))
    let start = try log.read(window: 7, after: nil)
    XCTAssertEqual(start.seq, 1000)
    XCTAssertTrue(start.entries.isEmpty)
    XCTAssertFalse(start.gap)
    log.append(note(.value, element: 1), window: 7)
    log.append(note(.focus, element: 2), window: 7)
    let both = try log.read(window: 7, after: start.seq)
    XCTAssertEqual(both.entries.map(\.seq), [1001, 1002])
    XCTAssertEqual(both.entries.map(\.kind), [.value, .focus])
    XCTAssertEqual(both.seq, 1002)
    XCTAssertEqual(try log.read(window: 7, after: 1001).entries.map(\.seq), [1002])
    let none = try log.read(window: 7, after: 1002)
    XCTAssertTrue(none.entries.isEmpty)
    XCTAssertEqual(none.seq, 1002)
    XCTAssertFalse(none.gap)
    // One counter for every window: a second window's log and its entries take the numbers after.
    log.begin(window: 8, pid: 1)
    let eight = try log.read(window: 8, after: nil).seq
    XCTAssertEqual(eight, 1003)
    log.append(note(.title), window: 8)
    XCTAssertEqual(try log.read(window: 8, after: eight).entries.map(\.seq), [1004])
  }

  func testACursorLeftOutMeansFromNow() throws {
    let log = makeLog()
    log.begin(window: 7, pid: 1)
    for i in 0..<3 { log.append(note(.value, element: i), window: 7) }
    let now = try log.read(window: 7, after: nil)
    XCTAssertTrue(now.entries.isEmpty)
    XCTAssertFalse(now.gap)
    XCTAssertEqual(now.seq, 1003)
    log.append(note(.layout), window: 7)
    XCTAssertEqual(try log.read(window: 7, after: now.seq).entries.map(\.kind), [.layout])
  }

  func testACursorTheRingNoLongerHasIsAGap() throws {
    let log = makeLog(ring: 4)
    log.begin(window: 7, pid: 1)
    for i in 0..<6 { log.append(note(.value, element: i), window: 7) }   // 1001 to 1006; the ring keeps 1003 to 1006
    let old = try log.read(window: 7, after: 1000)
    XCTAssertTrue(old.gap)
    XCTAssertTrue(old.entries.isEmpty, "a gap lists nothing: the caller reads the window again")
    XCTAssertEqual(old.seq, 1006)
    XCTAssertTrue(try log.read(window: 7, after: 1001).gap)
    // The newest number the ring let go has missed nothing: everything after it is still there.
    let edge = try log.read(window: 7, after: 1002)
    XCTAssertFalse(edge.gap)
    XCTAssertEqual(edge.entries.map(\.seq), [1003, 1004, 1005, 1006])
    XCTAssertFalse(try log.read(window: 7, after: 1006).gap)
  }

  func testACursorThatThisLogNeverGaveIsAGap() throws {
    let log = makeLog()
    log.begin(window: 7, pid: 1)
    log.append(note(.value, element: 1), window: 7)   // 1001
    // Above the newest entry: it cannot be from this run.
    XCTAssertTrue(try log.read(window: 7, after: 1002).gap)
    XCTAssertTrue(try log.read(window: 7, after: 5000).gap)
    XCTAssertTrue(try log.read(window: 7, after: 0).gap)
    // From before the lease: window 8 came under one after 1001 was handed out. Its log begins at a number of its
    // own, so no number from before it is good, the newest among them included.
    log.begin(window: 8, pid: 1)
    XCTAssertTrue(try log.read(window: 8, after: 1000).gap)
    XCTAssertTrue(try log.read(window: 8, after: 1001).gap)
    XCTAssertFalse(try log.read(window: 8, after: 1002).gap, "the number its log began at")
    // Another window's number is not this window's own.
    log.append(note(.value, element: 2), window: 7)   // 1003
    log.append(note(.value, element: 3), window: 8)   // 1004
    XCTAssertTrue(try log.read(window: 8, after: 1003).gap)
    // A gap holds nothing back: the call answers at once, whatever it was willing to wait.
    let held = try log.wait(window: 7, after: 4000, timeout: 5)
    XCTAssertTrue(held.gap)
    XCTAssertLessThan(held.waited, 1)
  }

  func testACursorFromAnotherRunIsAGapEvenWhenThatRunStartedLower() throws {
    let bits = (1 << ChangeLog.runBits) - 1
    // The first run, with its own random bits.
    let first = ChangeLog(firstSeq: ChangeLog.firstSeq(startedAt: Date(timeIntervalSince1970: 1_800_000_000), run: 0xABCDE), settle: 0)
    first.begin(window: 7, pid: 1)
    for i in 0..<5 { first.append(note(.value, element: i), window: 7) }
    let numbers = try first.read(window: 7, after: nil).seq
    XCTAssertEqual(numbers & bits, 0xABCDE, "every number of a run ends in its bits")
    let stale = numbers - (2 << ChangeLog.runBits)   // the third entry's number
    XCTAssertFalse(try first.read(window: 7, after: stale).gap)

    // The helper starts again, and the clock went back ten seconds meanwhile: the second run's base is lower.
    func second(run: Int) throws -> ChangeLog {
      let log = ChangeLog(firstSeq: ChangeLog.firstSeq(startedAt: Date(timeIntervalSince1970: 1_799_999_990), run: run), settle: 0)
      log.begin(window: 7, pid: 1)
      for i in 0..<30 { log.append(note(.value, element: i), window: 7) }
      return log
    }
    let again = try second(run: 0x12345)
    let range = try again.read(window: 7, after: nil).seq
    XCTAssertLessThan(stale, range, "the stale number lies among the second run's numbers")
    let reply = try again.read(window: 7, after: stale)
    XCTAssertTrue(reply.gap, "it ends in the first run's bits, so it is not a number of this run")
    XCTAssertTrue(reply.entries.isEmpty)
    // What the bits buy: a run that drew the same ones would take the number for its own thirteenth entry.
    XCTAssertFalse(try second(run: 0xABCDE).read(window: 7, after: stale).gap)
  }

  func testNumbersStayExactInJSON() {
    let first = ChangeLog.firstSeq(startedAt: Date(timeIntervalSince1970: 4_102_444_800), run: Int.max)   // the year 2100
    XCTAssertEqual(first & ((1 << ChangeLog.runBits) - 1), (1 << ChangeLog.runBits) - 1)
    // A million entries later the number is still one a JSON reader keeps exact.
    XCTAssertLessThan(first + (1_000_000 << ChangeLog.runBits), 9_007_199_254_740_991)
  }

  // MARK: merging

  func testRepeatsOnOneElementMergeUntilTheEntryIsRead() throws {
    let clock = Clock()
    let log = makeLog(clock: clock)
    log.begin(window: 7, pid: 1)
    log.append(note(.value, element: 1), window: 7)
    clock.t += 0.03
    log.append(note(.value, element: 1), window: 7)
    clock.t += 0.04
    log.append(ChangeNote(kind: .value, count: 3, element: 1), window: 7)
    var entries = try log.read(window: 7, after: 1000).entries
    XCTAssertEqual(entries.count, 1)
    XCTAssertEqual(entries.first?.count, 5)
    XCTAssertEqual(entries.first?.span ?? -1, 0.07, accuracy: 0.001)
    XCTAssertEqual(entries.first?.json["span_ms"] as? Int, 70)
    // That entry was read: a repeat right after it is a new one, or the reader would never see it.
    clock.t += 0.01
    log.append(note(.value, element: 1), window: 7)
    entries = try log.read(window: 7, after: 1001).entries
    XCTAssertEqual(entries.map(\.seq), [1002])
    XCTAssertEqual(entries.first?.count, 1)
    XCTAssertNil(entries.first?.json["span_ms"])

    // Apart: another element, another kind, another source, and the same element after the merge window.
    let other = makeLog(clock: clock)
    other.begin(window: 7, pid: 1)
    other.append(note(.value, element: 1), window: 7)
    other.append(note(.value, element: 2), window: 7)
    other.append(note(.selection, element: 1), window: 7)
    other.append(note(.moved, source: .poll), window: 7)
    other.append(note(.moved), window: 7)
    // An entry further back joins too, when it is the same element inside the window.
    other.append(note(.value, element: 1), window: 7)
    clock.t += ChangeLog.mergeWindow + 0.01
    other.append(note(.value, element: 1), window: 7)
    let apart = try other.read(window: 7, after: 1000).entries
    XCTAssertEqual(apart.map(\.kind), [.value, .value, .selection, .moved, .moved, .value])
    XCTAssertEqual(apart.map(\.count), [2, 1, 1, 1, 1, 1])
  }

  func testACursorHandedOutSealsWhatCameBeforeIt() throws {
    let log = makeLog()
    log.begin(window: 7, pid: 1)
    log.append(note(.value, element: 1), window: 7)
    // "From now" lists nothing, and the caller holds 1001 all the same.
    let now = try log.read(window: 7, after: nil)
    XCTAssertEqual(now.seq, 1001)
    log.append(note(.value, element: 1), window: 7)
    let after = try log.read(window: 7, after: now.seq)
    XCTAssertEqual(after.entries.map(\.seq), [1002], "a repeat that joined 1001 would never reach the caller that holds it")
  }

  func testTheTickDoesNotRepeatWhatANotificationSaid() throws {
    let clock = Clock()
    let log = makeLog(clock: clock)
    log.begin(window: 7, pid: 1)
    log.append(note(.moved), window: 7)
    clock.t += 0.3
    log.append(note(.moved, source: .poll), window: 7)
    XCTAssertEqual(try log.read(window: 7, after: 1000).entries.map(\.source), [.notify])
    clock.t += ChangeLog.pollCovers + 1
    log.append(note(.moved, source: .poll), window: 7)
    log.append(note(.resized, source: .poll), window: 7)
    let entries = try log.read(window: 7, after: 1001).entries
    XCTAssertEqual(entries.map(\.source), [.poll, .poll])
    XCTAssertEqual(entries.map(\.kind), [.moved, .resized])
    XCTAssertEqual(entries.first?.json["source"] as? String, "poll")
  }

  // MARK: what an entry may carry

  func testAnEntryCarriesRoleAndLabelAndNeverAValue() throws {
    XCTAssertEqual(ChangeDetail.readAttributes, ["AXRole", "AXSubrole", "AXTitle", "AXDescription"])
    XCTAssertFalse(ChangeDetail.readAttributes.contains("AXValue"))
    XCTAssertFalse(ChangeDetail.readAttributes.contains("AXSelectedText"))
    XCTAssertEqual(ChangeDetail.of(role: "AXButton", subrole: nil, title: "Save", description: "Saves the timetable"), .element(role: "AXButton", label: "Save"))
    XCTAssertEqual(ChangeDetail.of(role: "AXTextField", subrole: "", title: "", description: "Departure"), .element(role: "AXTextField", label: "Departure"))
    // A static text is named by its value in a tree read. The log has no value to name it by.
    XCTAssertEqual(ChangeDetail.of(role: "AXStaticText", subrole: nil, title: nil, description: nil), .element(role: "AXStaticText", label: ""))
    XCTAssertEqual(ChangeDetail.of(role: "AXButton", subrole: "AXCloseButton", title: nil, description: nil), .element(role: "AXButton", label: "close"))
    // The label is cut as a tree line cuts it, on one line.
    let long = String(repeating: "ferry ", count: 40)
    guard case .element(_, let label)? = ChangeDetail.of(role: "AXLink", subrole: nil, title: long, description: nil) else { return XCTFail("no label") }
    XCTAssertEqual(label, AXTree.clean(long, AXTree.labelWidth))
    XCTAssertEqual(label.count, AXTree.labelWidth + 1)
    XCTAssertEqual(ChangeDetail.of(role: "AXButton", subrole: nil, title: "Two\nlines \"quoted\"", description: nil), .element(role: "AXButton", label: "Two lines 'quoted'"))
    // An element that gave no role is not described at all.
    XCTAssertNil(ChangeDetail.of(role: nil, subrole: nil, title: "Save", description: nil))
    XCTAssertNil(ChangeDetail.of(role: "", subrole: nil, title: "Save", description: nil))

    let log = makeLog()
    log.begin(window: 7, pid: 1)
    log.append(ChangeNote(kind: .value, element: 1, detail: .element(role: "AXTextField", label: "Departure")), window: 7)
    log.append(ChangeNote(kind: .destroyed, element: 2), window: 7)
    log.append(ChangeNote(kind: .menuOpened, element: 3, detail: .element(role: "AXMenu", label: ""), appWide: true), window: 7)
    let entries = try log.read(window: 7, after: 1000).entries
    guard entries.count == 3 else { return XCTFail("\(entries.count) entries, not 3") }
    XCTAssertEqual(entries[0].json["role"] as? String, "AXTextField")
    XCTAssertEqual(entries[0].json["label"] as? String, "Departure")
    XCTAssertNil(entries[1].json["role"])
    XCTAssertNil(entries[1].json["label"])
    XCTAssertNil(entries[2].json["label"], "an empty label is left out")
    XCTAssertEqual(entries[2].json["scope"] as? String, "app")
    for entry in entries {
      XCTAssertTrue(Set(entry.json.keys).isSubset(of: ChangeEntry.fields), "\(entry.json.keys.sorted())")
      XCTAssertNil(entry.json["value"])
    }
    XCTAssertFalse(ChangeEntry.fields.contains("value"))
  }

  func testNothingOfAPasswordFieldIsLogged() throws {
    XCTAssertEqual(ChangeDetail.of(role: "AXSecureTextField", subrole: nil, title: "Password", description: nil), .secure)
    XCTAssertEqual(ChangeDetail.of(role: "AXTextField", subrole: "AXSecureTextField", title: "Password", description: nil), .secure)
    let log = makeLog()
    log.begin(window: 7, pid: 1)
    var told = 0
    log.onDirty = { _, _, _ in told += 1 }
    _ = try log.read(window: 7, after: nil, client: "a")
    // A count here would be the number of characters typed.
    log.append(ChangeNote(kind: .value, count: 12, element: 1, detail: .secure), window: 7)
    log.append(ChangeNote(kind: .focus, element: 1, detail: .secure), window: 7)
    let reply = try log.read(window: 7, after: 1000)
    XCTAssertTrue(reply.entries.isEmpty)
    XCTAssertEqual(reply.heard, 0)
    XCTAssertEqual(reply.seq, 1000)
    XCTAssertEqual(told, 0)
  }

  // MARK: the keyboard and password fields

  /// What stands for the helper's reads in a drain: where the app's keyboard is and what each element is. An
  /// element that is not listed was not read.
  final class FakeApp {
    var keyboard: ChangeKeyboard = .clear
    var elements: [Int: ChangeRead] = [:]
    var asked: [String] = []
  }
  static let root = 40, password = 41, departure = 42
  /// A page in a window: its root, a password field and a text field.
  func page(window: UInt32 = 7) -> FakeApp {
    let app = FakeApp()
    app.elements[Self.root] = ChangeRead(detail: .element(role: "AXWebArea", label: "Timetable"), placed: window)
    app.elements[Self.password] = ChangeRead(detail: .secure, placed: window)
    app.elements[Self.departure] = ChangeRead(detail: .element(role: "AXTextField", label: "Departure"), placed: window)
    return app
  }
  /// One drain of what an app posted about its elements, as the helper's observers hand it to the log.
  @discardableResult
  func drain(_ log: ChangeLog, _ app: FakeApp, _ posted: [(kind: ChangeKind, element: Int)], pid: Int32 = 1,
             at: TimeInterval) -> [Int32: TimeInterval] {
    var intake = ChangeIntake<Int>()
    for p in posted { intake.note(pid: pid, window: nil, kind: p.kind, element: p.element, at: at) }
    return log.drain(intake.drain(), keyboard: { _ in app.asked.append("keyboard"); return app.keyboard },
                     read: { element, kind in app.asked.append("\(kind.rawValue) \(element)"); return app.elements[element] ?? ChangeRead() })
  }
  /// A reply as a caller gets it, without its two clocks.
  func seen(_ reply: ChangeLog.Reply) -> String {
    var j = reply.json
    j["mono_ms"] = nil; j["waited_ms"] = nil
    let data = (try? JSONSerialization.data(withJSONObject: j, options: [.sortedKeys])) ?? Data()
    return String(decoding: data, as: UTF8.self)
  }

  func testKeysTypedIntoAPasswordFieldOfAPageLeaveNothing() throws {
    let clock = Clock()
    let log = makeLog(clock: clock)
    log.begin(window: 7, pid: 1, notify: .on)
    log.begin(window: 8, pid: 1)
    log.begin(window: 9, pid: 2, notify: .on)
    var told: [UInt32] = []
    log.onDirty = { _, window, _ in told.append(window) }
    let seven = try log.read(window: 7, after: nil, client: "a").seq
    let eight = try log.read(window: 8, after: nil, client: "a").seq
    let nine = try log.read(window: 9, after: nil, client: "a").seq
    let app = page()

    // The keyboard goes into the password field of the page in window 7. The app says that its focus moved, and
    // the drain reads where the keyboard is before it looks at anything else.
    app.keyboard = .secure
    clock.t += 1
    drain(log, app, [(.focus, Self.password)], at: clock.t)
    XCTAssertEqual(app.asked, ["keyboard"], "an app whose keyboard is in a password field is asked nothing more")
    let quiet = try log.read(window: 7, after: seven)
    XCTAssertEqual(quiet.notify, .off("password"))
    XCTAssertEqual(quiet.json["notify"] as? String, "off")
    XCTAssertEqual(quiet.json["notify_why"] as? String, "password")
    XCTAssertEqual(quiet.sources, ["poll"])
    XCTAssertTrue(quiet.entries.isEmpty)
    XCTAssertFalse(quiet.gap)
    XCTAssertEqual(quiet.seq, seven)
    XCTAssertEqual(quiet.heard, 0)
    // The state is the app's: its other window is not logged either, and its reply says why.
    XCTAssertEqual(try log.read(window: 8, after: eight).notify, .off("password"))

    // Twelve keys, each a drain of its own as at typing speed. A page may say a field's value and selection of the
    // field and of the page's root as well, and the root is no password field.
    let before = seen(quiet)
    XCTAssertFalse(before.isEmpty)
    for _ in 0..<12 {
      clock.t += 0.15
      drain(log, app, [(.value, Self.root), (.value, Self.password), (.selection, Self.root), (.selection, Self.password)], at: clock.t)
      let now = try log.read(window: 7, after: seven)
      XCTAssertEqual(seen(now), before, "no key, no count and no time of a key")
    }
    XCTAssertEqual(app.asked.filter { $0 != "keyboard" }, [], "no element was asked")
    XCTAssertEqual(try log.read(window: 8, after: eight).heard, 0)
    XCTAssertEqual(told, [])

    // Another app is logged as before.
    let other = FakeApp()
    other.elements[5] = ChangeRead(detail: .element(role: "AXButton", label: "Save"), placed: 9)
    drain(log, other, [(.title, 5)], pid: 2, at: clock.t)
    let third = try log.read(window: 9, after: nine)
    XCTAssertEqual(third.entries.map(\.kind), [.title])
    XCTAssertEqual(third.notify, .on)
    XCTAssertEqual(told, [9])
  }

  func testAnAppIsLoggedAgainOnceItsKeyboardHasLeftThePasswordFieldForAWhile() throws {
    let clock = Clock()
    let log = makeLog(clock: clock)
    log.begin(window: 7, pid: 1, notify: .on)
    var told: [Int] = []
    log.onDirty = { _, _, seq in told.append(seq) }
    let app = page()
    let early = try log.read(window: 7, after: nil, client: "a").seq
    app.keyboard = .secure
    XCTAssertEqual(drain(log, app, [(.focus, Self.password)], at: clock.t)[1], ChangeLog.quietFloor, "read again, while it is quiet")

    // The keyboard leaves the field. The app stays quiet: what it says of a key pressed just before may come late.
    app.keyboard = .clear
    clock.t += 1
    XCTAssertEqual(drain(log, app, [(.focus, Self.departure)], at: clock.t)[1], ChangeLog.quietFloor)
    XCTAssertEqual(try log.read(window: 7, after: early).notify, .off("password"))
    clock.t += 0.03125
    drain(log, app, [(.value, Self.root)], at: clock.t)
    XCTAssertTrue(try log.read(window: 7, after: early).entries.isEmpty)
    // Read again too soon: how long is left.
    clock.t += 0.96875
    XCTAssertEqual(log.keyboard(pid: 1, .clear), ChangeLog.quietFloor - 1)
    // Back in the field before the time is up: the wait starts over.
    clock.t += 0.5
    log.keyboard(pid: 1, .secure)
    clock.t += 1
    XCTAssertEqual(log.keyboard(pid: 1, .clear), ChangeLog.quietFloor)
    clock.t += ChangeLog.quietFloor - 0.125
    XCTAssertEqual(log.keyboard(pid: 1, .clear), 0.125)
    XCTAssertEqual(try log.read(window: 7, after: early).notify, .off("password"))
    XCTAssertEqual(told, [], "nobody is told while the app is quiet")

    // Out of it for long enough: the log begins again. A cursor from before is a gap, and the connection that
    // waits is told, or it would wait on what was not logged.
    clock.t += 0.125
    let ended = clock.t
    XCTAssertNil(log.keyboard(pid: 1, .clear))
    let again = try log.read(window: 7, after: early, client: "a")
    XCTAssertTrue(again.gap)
    XCTAssertTrue(again.entries.isEmpty)
    XCTAssertEqual(again.notify, .on)
    XCTAssertEqual(again.sources, ["notify", "poll"])
    XCTAssertNotEqual(again.seq, early)
    XCTAssertEqual(told, [again.seq])

    // What came before that moment is not logged afterwards either: it may be of the password field. A run on one
    // element that went on past the moment is one change at its last time.
    var intake = ChangeIntake<Int>()
    intake.note(pid: 1, window: nil, kind: .value, element: Self.root, at: ended - 0.25)
    for at in [ended - 0.25, ended + 0.25, ended + 0.5] { intake.note(pid: 1, window: nil, kind: .selection, element: Self.departure, at: at) }
    clock.t += 0.5
    log.drain(intake.drain(), keyboard: { _ in .clear }, read: { element, _ in app.elements[element] ?? ChangeRead() })
    let after = try log.read(window: 7, after: again.seq)
    XCTAssertEqual(after.entries.map(\.kind), [.selection])
    XCTAssertEqual(after.entries.first?.count, 1)
    XCTAssertEqual(after.entries.first?.label, "Departure")
    XCTAssertEqual(after.heard, 1)
    XCTAssertEqual(ChangeLog.quietFloor, 2)
  }

  func testEveryQuietTimeEndsInALogThatBeginsAgain() throws {
    let clock = Clock()
    let log = makeLog(clock: clock)
    log.begin(window: 7, pid: 1, notify: .on)
    var told: [Int] = []
    log.onDirty = { _, _, seq in told.append(seq) }
    _ = try log.read(window: 7, after: nil, client: "a")
    func quietTime() {
      log.keyboard(pid: 1, .secure)
      clock.t += 1
      log.keyboard(pid: 1, .clear)
      clock.t += ChangeLog.quietFloor
      log.keyboard(pid: 1, .clear)
    }
    quietTime()
    guard let number = told.first, told.count == 1 else { return XCTFail("told \(told.count) times, not once") }
    // The connection asks nothing and takes the number its event carried as its cursor. The app is quiet once
    // more: what it did then is not in the log, so that number must not pass for a cursor that missed nothing.
    quietTime()
    let reply = try log.read(window: 7, after: number)
    XCTAssertTrue(reply.gap)
    XCTAssertEqual(told.count, 1, "told once: it has not asked since")
  }

  func testALogBeginsAgainAfterItsEventHandedOutANumber() throws {
    let log = makeLog()
    log.begin(window: 7, pid: 1, notify: .off("pending"))
    var told: [Int] = []
    log.onDirty = { _, _, seq in told.append(seq) }
    _ = try log.read(window: 7, after: nil, client: "a")
    log.setNotify(pid: 1, .webOff)
    guard let number = told.first, told.count == 1 else { return XCTFail("told \(told.count) times, not once") }
    // The connection asks nothing and takes the number of its event as its cursor. Then more is heard once more.
    log.setNotify(pid: 1, .on)
    XCTAssertTrue(try log.read(window: 7, after: number).gap)
  }

  func testAnAppWhoseKeyboardCannotBeReadIsNotLogged() throws {
    let clock = Clock()
    let log = makeLog(clock: clock)
    log.begin(window: 7, pid: 1, notify: .on)
    let cursor = try log.read(window: 7, after: nil, client: "a").seq
    let app = page()
    // The app does not answer in time where its keyboard is. It may be in a password field: off until it is read.
    app.keyboard = .unread
    for _ in 0..<3 {
      clock.t += 5
      XCTAssertEqual(drain(log, app, [(.value, Self.departure), (.title, Self.departure)], at: clock.t)[1], ChangeLog.quietFloor,
                     "it is asked again, however long it does not answer")
      let reply = try log.read(window: 7, after: cursor)
      XCTAssertEqual(reply.json["notify"] as? String, "off")
      XCTAssertEqual(reply.json["notify_why"] as? String, "unread")
      XCTAssertEqual(reply.sources, ["poll"])
      XCTAssertTrue(reply.entries.isEmpty)
      XCTAssertEqual(reply.heard, 0)
    }
    XCTAssertEqual(app.asked.filter { $0 != "keyboard" }, [])
    // What the tick sees is still logged, and the reply says that the tick alone feeds the log.
    log.append(note(.moved, source: .poll), window: 7)
    XCTAssertEqual(try log.read(window: 7, after: cursor).entries.map(\.source), [.poll])
    // Read in a password field after all: the reply says so, and keeps saying so when a later read is not
    // answered, or the reason would change with the keys.
    app.keyboard = .secure
    drain(log, app, [(.value, Self.root)], at: clock.t)
    XCTAssertEqual(try log.read(window: 7, after: nil).notify, .off("password"))
    app.keyboard = .unread
    drain(log, app, [(.value, Self.root)], at: clock.t)
    XCTAssertEqual(try log.read(window: 7, after: nil).notify, .off("password"))
    // It answers again, outside a password field, and still does a while later: logged again, from a new number.
    app.keyboard = .clear
    clock.t += 1
    drain(log, app, [(.title, Self.departure)], at: clock.t)
    clock.t += ChangeLog.quietFloor
    XCTAssertNil(log.keyboard(pid: 1, .clear))
    XCTAssertTrue(try log.read(window: 7, after: cursor).gap)
    let on = try log.read(window: 7, after: nil)
    XCTAssertEqual(on.notify, .on)
    clock.t += 1
    drain(log, app, [(.title, Self.departure)], at: clock.t)
    XCTAssertEqual(try log.read(window: 7, after: on.seq).entries.map(\.kind), [.title])
  }

  func testWhereTheKeyboardIsComesFromWhatTheAppAnswers() {
    func of(_ reading: FocusReading<Int>, _ detail: ChangeDetail?) -> ChangeKeyboard { ChangeKeyboard.of(reading) { _ in detail } }
    let field = ChangeDetail.element(role: "AXTextField", label: "Departure")
    XCTAssertEqual(of(.named(1), .secure), .secure)
    XCTAssertEqual(of(.named(1), field), .clear)
    // The app named an element that then did not answer: it may be a password field.
    XCTAssertEqual(of(.named(1), nil), .unread)
    // The app did not answer, or the read failed: never read as an app whose keyboard is nowhere.
    XCTAssertEqual(of(.unread, field), .unread)
    for code in [AXCode.cannotComplete, AXCode.failure, AXCode.notImplemented, AXCode.apiDisabled, AXCode.invalidUIElement] {
      XCTAssertEqual(of(FocusReading<Int>.read(code: code, element: nil), field), .unread, "\(code)")
    }
    XCTAssertEqual(of(FocusReading<Int>.read(code: AXCode.success, element: nil), field), .unread, "an answer that names nothing it can use")
    // It answers that no element has its keyboard, or that it has no such thing: nobody types into it.
    XCTAssertEqual(of(.nothing, .secure), .clear)
    XCTAssertEqual(of(FocusReading<Int>.read(code: AXCode.noValue, element: nil), nil), .clear)
    XCTAssertEqual(of(FocusReading<Int>.read(code: AXCode.attributeUnsupported, element: nil), nil), .clear)
  }

  func testAPasswordFieldThatIsFilledWithoutTheKeyboardMakesItsAppQuiet() throws {
    let clock = Clock()
    let log = makeLog(clock: clock)
    log.begin(window: 7, pid: 1, notify: .on)
    var told = 0
    log.onDirty = { _, _, _ in told += 1 }
    let cursor = try log.read(window: 7, after: nil, client: "a").seq
    let app = page()   // its keyboard is in another element, or nowhere
    // The page says the new value of its root too, and the root came first. Nothing of a drain is logged before
    // all of it is read.
    clock.t += 1
    let again = drain(log, app, [(.value, Self.root), (.value, Self.password)], at: clock.t)
    XCTAssertEqual(app.asked, ["keyboard", "value 40", "value 41"])
    let reply = try log.read(window: 7, after: cursor)
    XCTAssertTrue(reply.entries.isEmpty)
    XCTAssertEqual(reply.heard, 0)
    XCTAssertEqual(reply.notify, .off("password"))
    XCTAssertEqual(told, 0)
    XCTAssertEqual(again[1], ChangeLog.quietFloor, "its keyboard was read outside the field: logged again after this long")
    // Until then nothing is logged, and a root that is drained later than its field says nothing.
    clock.t += 1
    drain(log, app, [(.value, Self.root), (.value, Self.departure)], at: clock.t)
    XCTAssertTrue(try log.read(window: 7, after: cursor).entries.isEmpty)
    XCTAssertEqual(app.asked.count, 4, "the keyboard, and no element")
    clock.t += 1
    XCTAssertNil(log.keyboard(pid: 1, .clear))
    XCTAssertTrue(try log.read(window: 7, after: cursor).gap)
    XCTAssertEqual(told, 1)
  }

  /// What is left of a field that is filled without the keyboard in it: the root's word, when a drain falls between
  /// it and the field's own. One entry with a count of one.
  func testARootThatIsDrainedBeforeItsPasswordFieldIsOneEntry() throws {
    let clock = Clock()
    let log = makeLog(clock: clock)
    log.begin(window: 7, pid: 1, notify: .on)
    let cursor = try log.read(window: 7, after: nil).seq
    let app = page()
    clock.t += 1
    drain(log, app, [(.value, Self.root)], at: clock.t)
    clock.t += 0.0625
    drain(log, app, [(.value, Self.password)], at: clock.t)
    let reply = try log.read(window: 7, after: cursor)
    XCTAssertEqual(reply.entries.map(\.kind), [.value])
    XCTAssertEqual(reply.entries.first?.count, 1)
    XCTAssertEqual(reply.entries.first?.role, "AXWebArea")
    XCTAssertEqual(reply.heard, 1)
    XCTAssertEqual(reply.notify, .off("password"))
  }

  func testAVisitToAPasswordFieldBetweenTwoDrainsLeavesNothing() throws {
    let clock = Clock()
    let log = makeLog(clock: clock)
    log.begin(window: 7, pid: 1, notify: .on)
    let cursor = try log.read(window: 7, after: nil).seq
    let app = page()
    // The keyboard came to the field, four keys were typed and it left, while the drain was held up behind another
    // app. The drain reads the keyboard outside the field, and the root's words came before the field's.
    var intake = ChangeIntake<Int>()
    for i in 1...4 {
      for element in [Self.root, Self.password] {
        intake.note(pid: 1, window: nil, kind: .value, element: element, at: clock.t + Double(i) / 8)
        intake.note(pid: 1, window: nil, kind: .selection, element: element, at: clock.t + Double(i) / 8)
      }
    }
    intake.note(pid: 1, window: nil, kind: .focus, element: Self.departure, at: clock.t + 0.75)
    clock.t += 1
    log.drain(intake.drain(), keyboard: { _ in .clear }, read: { element, _ in app.elements[element] ?? ChangeRead() })
    let reply = try log.read(window: 7, after: cursor)
    XCTAssertTrue(reply.entries.isEmpty)
    XCTAssertEqual(reply.heard, 0)
    XCTAssertEqual(reply.seq, cursor)
    XCTAssertEqual(reply.notify, .off("password"))
  }

  func testAValueOrASelectionOfAnElementThatWasNotReadMakesItsAppQuiet() throws {
    let field = ChangeDetail.element(role: "AXTextField", label: "Departure")
    for kind in ChangeKind.allCases {
      XCTAssertFalse(ChangeDetail.logs(kind, of: .secure), "\(kind): nothing of a password field")
      XCTAssertTrue(ChangeDetail.logs(kind, of: field), "\(kind)")
      // An element that was not read may be a password field, where each key typed is a value and a selection
      // change. Counting them as one is not enough: at typing speed each key is a drain of its own.
      XCTAssertEqual(ChangeDetail.logs(kind, of: nil), kind != .value && kind != .selection, "\(kind)")
    }
    let clock = Clock()
    let log = makeLog(clock: clock)
    log.begin(window: 7, pid: 1, notify: .on)
    log.begin(window: 8, pid: 1)
    var told = 0
    log.onDirty = { _, _, _ in told += 1 }
    let seven = try log.read(window: 7, after: nil, client: "a").seq
    let eight = try log.read(window: 8, after: nil, client: "a").seq
    let app = page()
    // Twelve keys into a field that does not answer in time, or is gone when the drain runs, each a drain of its
    // own. An entry for each, even with a count of one, would be the length of what was typed and when each came.
    for _ in 0..<12 {
      clock.t += 0.125
      drain(log, app, [(.layout, Self.departure), (.value, 44), (.selection, 44)], at: clock.t)
    }
    for (window, cursor) in [(UInt32(7), seven), (UInt32(8), eight)] {
      let reply = try log.read(window: window, after: cursor)
      XCTAssertTrue(reply.entries.isEmpty, "window \(window): nor the layout change of that drain, which was read")
      XCTAssertEqual(reply.heard, 0, "window \(window)")
      XCTAssertEqual(reply.seq, cursor, "window \(window)")
      XCTAssertEqual(reply.notify, .off("unread"), "window \(window)")
    }
    XCTAssertEqual(told, 0)
    XCTAssertEqual(app.asked.filter { $0 != "keyboard" }, ["layout 42", "value 44"], "once quiet, the app is asked for its keyboard only")
  }

  func testWhatADrainDidNotTellApartByElementIsNotRead() throws {
    let clock = Clock()
    let log = makeLog(clock: clock)
    log.begin(window: 7, pid: 1, notify: .on)
    let cursor = try log.read(window: 7, after: nil).seq
    let slots = ChangeIntake<Int>.slots
    let app = FakeApp()
    // The elements that fill the table are in a window of the app that nobody leased: in no log.
    for i in 0..<slots { app.elements[i] = ChangeRead(detail: .element(role: "AXCell", label: ""), placed: 9) }
    func storm(values: Int) -> [ChangeIntake<Int>.Bucket] {
      var intake = ChangeIntake<Int>()
      for i in 0..<slots { intake.note(pid: 1, window: nil, kind: .created, element: i, at: clock.t) }
      // Past the table an app's notifications are counted by kind alone, with no element to ask.
      for i in 0..<values { intake.note(pid: 1, window: nil, kind: .value, element: 1000 + i, at: clock.t) }
      for i in 0..<5 { intake.note(pid: 1, window: nil, kind: .layout, element: 2000 + i, at: clock.t) }
      return intake.drain()
    }
    var asked: [Int] = []
    log.drain(storm(values: 0), keyboard: { _ in .clear }, read: { element, _ in asked.append(element); return app.elements[element] ?? ChangeRead() })
    XCTAssertEqual(asked.sorted(), Array(0..<slots), "only an element that was told apart is asked")
    let first = try log.read(window: 7, after: cursor)
    XCTAssertEqual(first.entries.map(\.kind), [.layout], "what is not a value or a selection is logged for the app as before")
    XCTAssertEqual(first.entries.first?.count, 5)
    XCTAssertNil(first.entries.first?.role)
    XCTAssertEqual(first.entries.first?.appWide, true)
    XCTAssertEqual(first.heard, 5)
    // With values among them: they are of elements nobody read, and nothing of that drain is logged.
    clock.t += 1
    log.drain(storm(values: 12), keyboard: { _ in .clear }, read: { element, _ in app.elements[element] ?? ChangeRead() })
    let second = try log.read(window: 7, after: first.seq)
    XCTAssertTrue(second.entries.isEmpty)
    XCTAssertEqual(second.heard, 5)
    XCTAssertEqual(second.notify, .off("unread"))
  }

  func testWhatFeedsALogIsSaidInOnePlace() throws {
    let clock = Clock()
    let log = makeLog(clock: clock)
    log.begin(window: 7, pid: 1, notify: .webOff)
    let cursor = try log.read(window: 7, after: nil).seq
    log.keyboard(pid: 1, .secure)
    // The observer looks at an app again whenever a caller asks, and says what it found. That does not put the app
    // back on while its keyboard is in a password field.
    log.setNotify(pid: 1, .on)
    XCTAssertEqual(try log.read(window: 7, after: cursor).notify, .off("password"))
    log.setNotify(pid: 1, .webOff)
    XCTAssertEqual(try log.read(window: 7, after: cursor).notify, .off("password"))
    // A log that begins for another window of the app says the same.
    log.begin(window: 8, pid: 1)
    XCTAssertEqual(try log.read(window: 8, after: nil).notify, .off("password"))
    // What the observer said last holds once the app is logged again.
    log.setNotify(pid: 1, .on)
    log.keyboard(pid: 1, .clear)
    clock.t += ChangeLog.quietFloor
    log.keyboard(pid: 1, .clear)
    XCTAssertEqual(try log.read(window: 8, after: nil).notify, .on)
    XCTAssertTrue(try log.read(window: 7, after: cursor).gap)
    // An app that is not observed says why it is not, whatever is read of its keyboard.
    log.setNotify(pid: 1, .off("no_grant"))
    log.keyboard(pid: 1, .secure)
    XCTAssertEqual(try log.read(window: 7, after: nil).notify, .off("no_grant"))
    // With an app's last log goes what was known of its keyboard.
    log.end(window: 7)
    log.end(window: 8)
    log.begin(window: 7, pid: 1, notify: .on)
    XCTAssertEqual(try log.read(window: 7, after: nil).notify, .on)
    // A read of the keyboard of an app that has no log is nothing.
    XCTAssertNil(log.keyboard(pid: 3, .secure))
  }

  /// No test runs the helper's observers. What these hold of the live files is read from their source: everything
  /// the observers heard and read goes to the log, which decides, and a helper that does so says it in its hello.
  func testTheObserversHandWhatTheyHeardAndReadToTheLog() throws {
    let sources = URL(fileURLWithPath: "\(#filePath)").deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
      .appendingPathComponent("Sources/clara-screen")
    let source = try String(contentsOf: sources.appendingPathComponent("AXWatch.swift"), encoding: .utf8)
    XCTAssertTrue(source.contains("changes.drain(buckets, keyboard:"))
    XCTAssertTrue(source.contains("changes.keyboard(pid: pid, Self.keyboard(o.keys))"))
    for call in [".append(", "ChangeNote(", "ChangeLog.route("] {
      XCTAssertFalse(source.contains(call), "AXWatch.swift must not use \(call)")
    }
    // Where the file says what feeds an app's logs, it has read where the app's keyboard is on the line before.
    let lines = source.components(separatedBy: "\n")
    let says = lines.indices.filter { lines[$0].contains("changes.setNotify(pid: pid, Self.feeds(") }
    XCTAssertEqual(says.count, 2)
    for i in says where i > 0 { XCTAssertTrue(lines[i - 1].contains("sample(pid)"), "line \(i + 1)") }
    let app = try String(contentsOf: sources.appendingPathComponent("App.swift"), encoding: .utf8)
    XCTAssertTrue(app.contains("\"changes\": true,"))
    XCTAssertTrue(app.contains("\"changes_quiet\": true,"))
  }

  func testAChangeGoesToTheLogOfItsOwnWindowOnly() {
    var route = ChangeLog.route(kind: .value, placed: 7, leased: [7, 8])
    XCTAssertEqual(route.windows, [7])
    XCTAssertFalse(route.appWide)
    // In a window of the app that nobody leased: in no log.
    route = ChangeLog.route(kind: .value, placed: 9, leased: [7, 8])
    XCTAssertEqual(route.windows, [])
    // In no window that could be told: every leased window of the app hears of it, marked.
    route = ChangeLog.route(kind: .value, placed: nil, leased: [7, 8])
    XCTAssertEqual(route.windows, [7, 8])
    XCTAssertTrue(route.appWide)
    route = ChangeLog.route(kind: .menuOpened, placed: 9, leased: [7])
    XCTAssertEqual(route.windows, [7])
    XCTAssertTrue(route.appWide)
    XCTAssertEqual(ChangeLog.route(kind: .value, placed: nil, leased: []).windows, [])
  }

  func testKindsCoverEveryNotificationAsked() {
    for name in ChangeKind.appNotifications { XCTAssertNotNil(ChangeKind.of(notification: name, onWindow: false), name) }
    for name in ChangeKind.windowNotifications { XCTAssertNotNil(ChangeKind.of(notification: name, onWindow: true), name) }
    XCTAssertEqual(ChangeKind.of(notification: "AXUIElementDestroyed", onWindow: true), .closed)
    XCTAssertEqual(ChangeKind.of(notification: "AXUIElementDestroyed", onWindow: false), .destroyed)
    XCTAssertEqual(ChangeKind.of(notification: "AXSelectedTextChanged", onWindow: false), .selection)
    XCTAssertNil(ChangeKind.of(notification: "AXAnnouncementRequested", onWindow: false))
    XCTAssertEqual(ChangeKind.appNotifications.count, 14)
    XCTAssertEqual(ChangeKind.windowNotifications.count, 5)
  }

  // MARK: the lease

  func testQueuedNotificationsCannotFollowAWindowIntoItsNextLease() throws {
    let clock = Clock()
    let log = makeLog(clock: clock)
    log.begin(window: 7, pid: 1)
    let queued = clock.t
    log.end(window: 7)
    clock.t += 0.02
    log.begin(window: 7, pid: 1)
    var told = 0
    log.onDirty = { _, _, _ in told += 1 }
    let cursor = try log.read(window: 7, after: nil, client: "a").seq
    clock.t += 0.01
    // What ended before this log began is not this log's.
    log.append(ChangeNote(kind: .value, first: queued, last: queued), window: 7)
    var read = try log.read(window: 7, after: cursor)
    XCTAssertEqual(read.heard, 0)
    XCTAssertEqual(read.seq, cursor)
    XCTAssertTrue(read.entries.isEmpty)
    XCTAssertEqual(told, 0)
    // What began before it and ended in it cannot be split. It is one change at its last time: how often the
    // element changed before the log is not told, and the change the caller's cursor waits for is not lost.
    log.append(ChangeNote(kind: .selection, count: 5, first: queued, last: clock.t), window: 7)
    read = try log.read(window: 7, after: cursor)
    XCTAssertEqual(read.entries.map(\.kind), [.selection])
    XCTAssertEqual(read.entries.first?.count, 1)
    XCTAssertNil(read.entries.first?.json["span_ms"])
    XCTAssertEqual(read.entries.first?.json["mono_ms"] as? Int, Int((clock.t * 1000).rounded()))
    XCTAssertEqual(read.heard, 1)
    XCTAssertEqual(told, 1, "the connection that was answered is told of it")
    log.append(ChangeNote(kind: .value, first: clock.t, last: clock.t), window: 7)
    XCTAssertEqual(try log.read(window: 7, after: cursor).heard, 2)
  }

  func testNothingIsLoggedForAWindowWithoutALease() throws {
    let log = makeLog()
    log.append(note(.value, element: 1), window: 7)
    var error = refusal { _ = try log.read(window: 7, after: nil) }
    XCTAssertEqual(error?.code, .notLeased)
    XCTAssertEqual(error?.extra["reason"] as? String, "not_watched")
    XCTAssertEqual(error?.retryable, false)
    XCTAssertEqual(error?.extra["window"] as? Int, 7)

    log.begin(window: 7, pid: 1)
    XCTAssertFalse(log.begin(window: 7, pid: 1), "a lease that is renewed keeps its log")
    log.append(note(.value, element: 1), window: 7)
    let cursor = try log.read(window: 7, after: nil).seq
    // The lease ends: the log is emptied, and what comes after is logged nowhere.
    log.end(window: 7)
    log.append(note(.value, element: 2), window: 7)
    error = refusal { _ = try log.read(window: 7, after: cursor) }
    XCTAssertEqual(error?.extra["reason"] as? String, "not_watched")
    XCTAssertEqual(log.windows, [])
    // Leased again: a new log, with nothing of the old one. The old cursor is a gap, though no number was handed
    // out in between: what the window did while nobody held it was logged nowhere.
    log.begin(window: 7, pid: 1)
    XCTAssertTrue(try log.read(window: 7, after: nil).entries.isEmpty)
    XCTAssertEqual(try log.read(window: 7, after: nil).heard, 0)
    XCTAssertTrue(try log.read(window: 7, after: cursor).gap)
    log.begin(window: 8, pid: 1)

    // Stop: every log goes.
    log.endAll(ScreenError(.stopped, "screen control is stopped"))
    log.append(note(.value, element: 3), window: 7)
    XCTAssertEqual(log.windows, [])
    XCTAssertEqual(refusal { _ = try log.read(window: 8, after: nil) }?.code, .notLeased)
  }

  func testLogsAreCapped() {
    let log = makeLog()
    for w in 1...UInt32(ChangeLog.maxWindows) { XCTAssertTrue(log.begin(window: w, pid: 1)) }
    XCTAssertFalse(log.begin(window: 1000, pid: 1))
    // The window past the cap is not said to be under no lease: the reply names the cap, and the call may work later.
    let full = refusal { _ = try log.read(window: 1000, after: nil) }
    XCTAssertEqual(full?.code, .failed)
    XCTAssertEqual(full?.extra["reason"] as? String, "changes_full")
    XCTAssertEqual(full?.retryable, true)
    log.end(window: 1)
    XCTAssertEqual(refusal { _ = try log.read(window: 1000, after: nil) }?.extra["reason"] as? String, "not_watched")
    XCTAssertTrue(log.begin(window: 1000, pid: 1))
  }

  // MARK: who is told

  func testAConnectionIsToldOnceAfterItsOwnAnswer() throws {
    let log = makeLog()
    log.begin(window: 7, pid: 1)
    var told: [(clients: [String], window: UInt32, seq: Int)] = []
    log.onDirty = { told.append(($0, $1, $2)) }
    // Nobody asked: nobody is told. A host that never sends `changes` never hears the event.
    log.append(note(.value, element: 1), window: 7)
    XCTAssertEqual(told.count, 0)
    // "a" asks and is answered: it is told at the next change, once.
    let cursor = try log.read(window: 7, after: nil, client: "a").seq
    log.append(note(.value, element: 2), window: 7)
    XCTAssertEqual(told.count, 1)
    XCTAssertEqual(told.first?.clients, ["a"])
    XCTAssertEqual(told.first?.window, 7)
    XCTAssertEqual(told.first?.seq, cursor + 1)
    // A storm: a thousand more changes send nothing more until it has read.
    for i in 0..<1000 { log.append(note(.value, element: 100 + i), window: 7) }
    XCTAssertEqual(told.count, 1)
    let caught = try log.read(window: 7, after: nil, client: "a")
    XCTAssertEqual(caught.seq, cursor + 1001)
    log.append(note(.focus, element: 3), window: 7)
    XCTAssertEqual(told.count, 2)
    XCTAssertEqual(told.dropFirst().first?.seq, cursor + 1002)
    // A call that was refused arms nothing.
    _ = refusal { _ = try log.read(window: 99, after: nil, client: "b") }
    log.begin(window: 99, pid: 2)
    log.append(note(.value, element: 1), window: 99)
    XCTAssertEqual(told.count, 2)
    // A connection that may not see the window any more, or that has gone, is told nothing.
    _ = try log.read(window: 7, after: nil, client: "a")
    _ = try log.read(window: 7, after: nil, client: "c")
    log.forget(client: "a", window: 7)
    log.forget(client: "c")
    log.append(note(.layout), window: 7)
    XCTAssertEqual(told.count, 2)
  }

  func testAReplyThatLeavesEntriesBehindDoesNotArm() throws {
    let log = makeLog()
    log.begin(window: 7, pid: 1)
    var told = 0
    log.onDirty = { _, _, _ in told += 1 }
    for i in 0..<(ChangeLog.replyLimit + 6) { log.append(note(.value, element: i), window: 7) }
    let part = try log.read(window: 7, after: 1000, client: "a")
    XCTAssertEqual(part.entries.count, ChangeLog.replyLimit)
    XCTAssertTrue(part.more)
    XCTAssertEqual(part.seq, 1000 + ChangeLog.replyLimit)
    XCTAssertEqual(part.json["more"] as? Bool, true)
    log.append(note(.focus, element: 500), window: 7)
    XCTAssertEqual(told, 0, "it knows there is more and asks again")
    let rest = try log.read(window: 7, after: part.seq, client: "a")
    XCTAssertEqual(rest.entries.count, 7)
    XCTAssertFalse(rest.more)
    log.append(note(.focus, element: 501), window: 7)
    XCTAssertEqual(told, 1)
  }

  // MARK: holding

  func testAHeldCallAnswersAtTheNextEntryOrWhenItsTimeIsUp() throws {
    let log = makeLog()
    log.begin(window: 7, pid: 1)
    // Something newer is there: at once.
    log.append(note(.value, element: 1), window: 7)
    XCTAssertLessThan(try log.wait(window: 7, after: 1000, timeout: 5).waited, 1)
    // Nothing newer: the call holds until there is.
    Thread.detachNewThread { Thread.sleep(forTimeInterval: 0.3); log.append(self.note(.focus, element: 2), window: 7) }
    let woken = try log.wait(window: 7, after: 1001, timeout: 5)
    XCTAssertEqual(woken.entries.map(\.kind), [.focus])
    XCTAssertGreaterThan(woken.waited, 0.05)
    XCTAssertLessThan(woken.waited, 4)
    // Nothing comes: it answers when its time is up, with no entry and what feeds the log. Never "nothing changed".
    let timedOutRead = try log.wait(window: 7, after: woken.seq, timeout: 0.1)
    XCTAssertTrue(timedOutRead.entries.isEmpty)
    XCTAssertFalse(timedOutRead.gap)
    XCTAssertGreaterThanOrEqual(timedOutRead.waited, 0.09)
    XCTAssertEqual(timedOutRead.json["waited_ms"] as? Int, Int((timedOutRead.waited * 1000).rounded()))
    XCTAssertNil(timedOutRead.json["changed"])
    XCTAssertNotNil(timedOutRead.json["sources"])
  }

  func testAHoldIsBoundedInTimeAndInNumber() throws {
    let defaults = try Request(["window": 5]).changesOptions()
    XCTAssertEqual(defaults.window, 5)
    XCTAssertNil(defaults.after)
    XCTAssertEqual(defaults.timeout, 0)
    let asked = try Request(["window": 5, "after_seq": 12, "timeout_ms": 2500]).changesOptions()
    XCTAssertEqual(asked.after, 12)
    XCTAssertEqual(asked.timeout, 2.5)
    XCTAssertEqual(try Request(["window": 5, "timeout_ms": 600_000]).changesOptions().timeout, ChangeLog.maxHold)
    XCTAssertEqual(ChangeLog.maxHold, 10)
    XCTAssertEqual(try Request(["window": 5, "timeout_ms": -4]).changesOptions().timeout, 0)
    let bad: [JSON] = [[:], ["window": 0], ["window": "5"], ["window": 5, "after_seq": -1], ["window": 5, "after_seq": 1.5],
                       ["window": 5, "after_seq": true], ["window": 5, "timeout_ms": "long"]]
    for fields in bad {
      XCTAssertThrowsError(try Request(fields).changesOptions()) { XCTAssertEqual(($0 as? ScreenError)?.code, .badRequest) }
    }
    XCTAssertEqual(RequestGate.lane("changes"), .worker)
    XCTAssertLessThan(ChangeLog.maxHeld, RequestGate().maxWorkers, "held calls leave workers for every other op")

    // No more than maxHeld calls hold at once: the next is refused, and one that does not hold still answers.
    let log = makeLog()
    log.begin(window: 7, pid: 1)
    // Any caller can be the last to arrive. A polling call would compete for the last slot itself.
    let refused = expectation(description: "one excess wait is refused")
    refused.assertForOverFulfill = true
    let done = DispatchGroup()
    for _ in 0...ChangeLog.maxHeld {
      done.enter()
      Thread.detachNewThread {
        defer { done.leave() }
        do {
          let reply = try log.wait(window: 7, after: nil, timeout: ChangeLog.maxHold)
          XCTAssertEqual(reply.entries.map(\.kind), [.value])
        } catch let busy as ScreenError {
          XCTAssertEqual(busy.code, .failed)
          XCTAssertEqual(busy.retryable, true)
          XCTAssertEqual(busy.extra["reason"] as? String, "changes_busy")
          refused.fulfill()
        } catch { XCTFail("unexpected wait error: \(error)") }
      }
    }
    wait(for: [refused], timeout: 5)
    XCTAssertNoThrow(try log.read(window: 7, after: nil))
    log.append(note(.value, element: 1), window: 7)
    XCTAssertEqual(done.wait(timeout: .now() + 5), .success, "an entry lets every held call go")
  }

  func testAHeldCallOnALogThatEndsGetsWhatItHasNotReadOrTheReason() throws {
    let log = makeLog()
    log.begin(window: 7, pid: 1)
    // The window closed: the tick writes that, and the lease and the log end with it.
    Thread.detachNewThread {
      Thread.sleep(forTimeInterval: 0.3)
      log.append(self.note(.closed, source: .poll), window: 7)
      log.end(window: 7)
    }
    let last = try log.wait(window: 7, after: 1000, timeout: 5)
    XCTAssertEqual(last.entries.map(\.kind), [.closed])
    XCTAssertEqual(last.entries.map(\.source), [.poll])

    // Stop, or a lock: the held call is refused as that.
    log.begin(window: 8, pid: 1)
    Thread.detachNewThread { Thread.sleep(forTimeInterval: 0.3); log.endAll(ScreenError(.locked, "the screen is locked or asleep")) }
    let error = refusal { _ = try log.wait(window: 8, after: nil, timeout: 5) }
    XCTAssertEqual(error?.code, .locked)
  }

  // MARK: what feeds a log

  func testTheReplyNamesWhatFeedsTheLog() throws {
    let log = makeLog()
    log.begin(window: 7, pid: 1, notify: .off("observer_cap"))
    var reply = try log.read(window: 7, after: nil)
    XCTAssertEqual(reply.sources, ["poll"])
    XCTAssertEqual(reply.json["notify"] as? String, "off")
    XCTAssertEqual(reply.json["notify_why"] as? String, "observer_cap")
    XCTAssertEqual(reply.json["heard"] as? Int, 0)
    log.setNotify(pid: 1, .on)
    log.append(ChangeNote(kind: .value, count: 4, element: 1), window: 7)
    log.append(note(.moved, source: .poll), window: 7)
    reply = try log.read(window: 7, after: nil)
    XCTAssertEqual(reply.sources, ["notify", "poll"])
    XCTAssertEqual(reply.json["notify"] as? String, "on")
    XCTAssertNil(reply.json["notify_why"])
    XCTAssertEqual(reply.heard, 4, "what the tick saw is not something the app said")
    // A page that posts nothing: the reply says so and does not pass for an unchanged window.
    log.setNotify(pid: 1, .webOff)
    reply = try log.read(window: 7, after: nil)
    XCTAssertEqual(reply.json["notify"] as? String, "web_off")
    XCTAssertEqual(reply.sources, ["notify", "poll"])
    // A second window of the app starts as the first stands; another app's does not.
    log.begin(window: 8, pid: 1)
    log.begin(window: 9, pid: 2)
    XCTAssertEqual(try log.read(window: 8, after: nil).notify, .webOff)
    XCTAssertEqual(try log.read(window: 9, after: nil).notify, .off("pending"))
    for key in ["changed", "unchanged", "idle"] { XCTAssertNil(reply.json[key]) }
  }

  func testACursorFromBeforeMoreOfTheAppWasHeardIsAGap() throws {
    let log = makeLog()
    log.begin(window: 7, pid: 1, notify: .off("pending"))
    var told: [Int] = []
    log.onDirty = { _, _, seq in told.append(seq) }
    // Answered while the app was not heard yet (its subscription took longer than a call waits for it).
    let early = try log.read(window: 7, after: nil, client: "a")
    XCTAssertEqual(early.json["notify_why"] as? String, "pending")
    // The app begins to be heard. What it did since that cursor was handed out was not heard: the cursor is a
    // gap, and the connection that waits to be told is told, or it would wait on a change that was missed.
    log.setNotify(pid: 1, .webOff)
    XCTAssertEqual(told.count, 1)
    let heard = try log.read(window: 7, after: early.seq, client: "a")
    XCTAssertTrue(heard.gap)
    XCTAssertEqual(heard.notify, .webOff)
    XCTAssertEqual(told.first, heard.seq)
    XCTAssertFalse(try log.read(window: 7, after: heard.seq).gap)
    // Its page begins to post: again more is heard than when the cursor was handed out.
    log.setNotify(pid: 1, .on)
    XCTAssertTrue(try log.read(window: 7, after: heard.seq).gap)
    XCTAssertEqual(told.count, 2)
    // The same again, or less, begins nothing again.
    let cursor = try log.read(window: 7, after: nil).seq
    log.setNotify(pid: 1, .on)
    log.setNotify(pid: 1, .webOff)
    XCTAssertFalse(try log.read(window: 7, after: cursor).gap)
    // A log that has handed out no cursor has none to make a gap of.
    log.begin(window: 8, pid: 2, notify: .off("pending"))
    log.setNotify(pid: 2, .on)
    let first = try log.read(window: 8, after: nil)
    XCTAssertFalse(try log.read(window: 8, after: first.seq).gap)
    XCTAssertEqual(told.count, 2)
  }

  func testACallWaitsBrieflyForAnAppThatIsBeingSubscribedTo() throws {
    let settle = 0.8
    let log = ChangeLog(firstSeq: 999, stride: 1, settle: settle)
    log.begin(window: 7, pid: 1)   // not heard yet: the subscription is on its way
    Thread.detachNewThread { Thread.sleep(forTimeInterval: 0.05); log.setNotify(pid: 1, .on) }
    let first = try log.read(window: 7, after: nil)
    XCTAssertEqual(first.notify, .on, "the answer waited for the app to be heard")
    XCTAssertLessThan(first.waited, settle)
    // So the cursor it was given is from when the app is heard, and stays good.
    XCTAssertFalse(try log.read(window: 7, after: first.seq).gap)
    // An app that takes longer is not waited for: the answer says that it is not heard yet.
    log.begin(window: 8, pid: 2)
    let slow = try log.read(window: 8, after: nil)
    XCTAssertEqual(slow.json["notify_why"] as? String, "pending")
    XCTAssertGreaterThanOrEqual(slow.waited, settle - 0.01)
    XCTAssertEqual(ChangeLog.settle, 0.25)
  }

  // MARK: a storm

  func testAStormCostsATableOfFixedSize() {
    var intake = ChangeIntake<Int>()
    XCTAssertTrue(intake.note(pid: 1, window: nil, kind: .value, element: 0, at: 1))
    for i in 1..<10_000 { XCTAssertFalse(intake.note(pid: 1, window: nil, kind: .value, element: i % 500, at: 1 + Double(i) / 10_000)) }
    // A leased window's own notifications are kept apart from what the table could not tell apart.
    intake.note(pid: 1, window: 7, kind: .moved, element: nil, at: 2)
    intake.note(pid: 1, window: 7, kind: .moved, element: nil, at: 2.5)
    XCTAssertLessThanOrEqual(intake.count, ChangeIntake<Int>.slots + 2)
    let buckets = intake.drain()
    XCTAssertEqual(buckets.filter { $0.key.element != nil }.count, ChangeIntake<Int>.slots)
    XCTAssertEqual(buckets.reduce(0) { $0 + $1.count }, 10_002, "every notification is counted")
    let rest = buckets.filter { $0.key.element == nil && $0.key.window == nil }
    XCTAssertEqual(rest.count, 1)
    XCTAssertEqual(rest.first?.key.kind, .value)
    let moved = buckets.filter { $0.key.window == 7 }
    XCTAssertEqual(moved.map(\.count), [2])
    XCTAssertEqual(moved.first?.first, 2)
    XCTAssertEqual(moved.first?.last, 2.5)
    XCTAssertEqual(buckets.first?.key.element, 0, "in the order each first came")
    XCTAssertTrue(intake.isEmpty)
    XCTAssertTrue(intake.note(pid: 1, window: nil, kind: .focus, element: 1, at: 3), "the next one asks for a drain again")
  }

  func testAStormFillsNoMoreThanTheRing() throws {
    let log = makeLog()
    log.begin(window: 7, pid: 1)
    for i in 0..<5000 { log.append(note(.value, element: i), window: 7) }
    let reply = try log.read(window: 7, after: 1000)
    XCTAssertTrue(reply.gap)
    let kept = try log.read(window: 7, after: 1000 + 5000 - ChangeLog.ringSize)
    XCTAssertFalse(kept.gap)
    XCTAssertEqual(kept.entries.count, ChangeLog.replyLimit)
    XCTAssertTrue(kept.more)
    XCTAssertEqual(ChangeLog.ringSize, 256)
  }

  // MARK: observers

  func testOneObserverForEachAppWithALeasedWindow() throws {
    let source = FakeSource()
    let watch = ChangeWatch(log: makeLog(), source: source, own: 99)
    watch.watch(window: 10, pid: 5)
    watch.watch(window: 11, pid: 5)
    watch.watch(window: 10, pid: 5)   // a lease that is renewed
    watch.watch(window: 20, pid: 6)
    XCTAssertEqual(source.calls, ["attach 5", "observe 10 of 5", "observe 11 of 5", "attach 6", "observe 20 of 6"])
    XCTAssertEqual(Set(watch.observed), [5, 6])
    XCTAssertEqual(try watch.log.read(window: 11, after: nil).notify, .on)
    XCTAssertEqual(try watch.log.read(window: 11, after: nil).sources, ["notify", "poll"])
  }

  func testObserversEndWithTheLeaseTheAppStopAndLock() throws {
    let source = FakeSource()
    let watch = ChangeWatch(log: makeLog(), source: source, own: 99)
    // The lease ends: the window is let go, and the app's observer goes with its last window.
    watch.watch(window: 10, pid: 5)
    watch.watch(window: 11, pid: 5)
    source.calls = []
    watch.unwatch(window: 10)
    XCTAssertEqual(source.calls, ["ignore 10 of 5"])
    XCTAssertEqual(watch.observed, [5])
    watch.unwatch(window: 11)
    XCTAssertEqual(source.calls, ["ignore 10 of 5", "ignore 11 of 5", "detach 5"])
    XCTAssertEqual(watch.observed, [])
    watch.log.append(note(.value, element: 1), window: 10)
    XCTAssertEqual(refusal { _ = try watch.log.read(window: 10, after: nil) }?.extra["reason"] as? String, "not_watched")
    watch.unwatch(window: 10)   // asked twice, nothing more is done
    XCTAssertEqual(source.calls.count, 3)

    // The app quits.
    watch.watch(window: 12, pid: 5)
    source.calls = []
    watch.retire(pid: 5)
    XCTAssertEqual(source.calls, ["detach 5"])
    XCTAssertEqual(watch.observed, [])
    XCTAssertEqual(watch.log.windows, [])

    // Stop, and a locked screen: every observer and every log.
    for why in [ScreenError(.stopped, "screen control is stopped"), ScreenError(.locked, "the screen is locked or asleep")] {
      watch.watch(window: 13, pid: 5)
      watch.watch(window: 21, pid: 6)
      source.calls = []
      watch.unwatchAll(why)
      XCTAssertEqual(Set(source.calls), ["detach 5", "detach 6"])
      XCTAssertEqual(watch.observed, [])
      XCTAssertEqual(watch.log.windows, [])
      watch.log.append(note(.value, element: 1), window: 13)
      XCTAssertEqual(refusal { _ = try watch.log.read(window: 13, after: nil) }?.code, .notLeased)
    }
    // After a lock the leases are still held: the next tick asks again, and the logs begin anew.
    watch.watch(window: 13, pid: 5)
    XCTAssertEqual(watch.observed, [5])
    XCTAssertTrue(try watch.log.read(window: 13, after: nil).entries.isEmpty)
  }

  func testTheHelperItselfIsNeverObserved() throws {
    let source = FakeSource()
    let watch = ChangeWatch(log: makeLog(), source: source, own: 99)
    watch.watch(window: 30, pid: 99)
    XCTAssertEqual(source.calls, [])
    XCTAssertEqual(watch.observed, [])
    let reply = try watch.log.read(window: 30, after: nil)
    XCTAssertEqual(reply.notify, .off("own_process"))
    XCTAssertEqual(reply.sources, ["poll"])
    watch.unwatch(window: 30)
    XCTAssertEqual(source.calls, [])
    XCTAssertEqual(watch.log.windows, [])
  }

  func testObserversAreCapped() throws {
    let source = FakeSource()
    let watch = ChangeWatch(log: makeLog(), source: source, own: 99, maxObservers: 2)
    watch.watch(window: 1, pid: 1)
    watch.watch(window: 2, pid: 2)
    watch.watch(window: 3, pid: 3)
    XCTAssertEqual(Set(watch.observed), [1, 2])
    XCTAssertFalse(source.calls.contains("attach 3"))
    // The window past the cap has a log all the same, and says that only the tick feeds it.
    let reply = try watch.log.read(window: 3, after: nil)
    XCTAssertEqual(reply.json["notify_why"] as? String, "observer_cap")
    XCTAssertEqual(reply.sources, ["poll"])
    // A second window of an app that is observed costs no observer.
    watch.watch(window: 4, pid: 1)
    XCTAssertEqual(try watch.log.read(window: 4, after: nil).notify, .on)
    // One goes, and the window that waited has its place the next time it is asked about. Its log is the one it had.
    watch.log.append(note(.moved, source: .poll), window: 3)
    let cursor = try watch.log.read(window: 3, after: nil).seq
    watch.unwatch(window: 2)
    watch.watch(window: 3, pid: 3)
    XCTAssertEqual(Set(watch.observed), [1, 3])
    XCTAssertEqual(Array(source.calls.suffix(2)), ["attach 3", "observe 3 of 3"])
    let observed = try watch.log.read(window: 3, after: cursor)
    XCTAssertEqual(observed.notify, .on)
    XCTAssertTrue(observed.gap, "the cursor is from before the app was heard")
    watch.watch(window: 5, pid: 4)
    XCTAssertEqual(Set(watch.observed), [1, 3])
    XCTAssertEqual(try watch.log.read(window: 5, after: nil).json["notify_why"] as? String, "observer_cap")
    XCTAssertEqual(ChangeWatch.maxObservers, 16)
  }

  func testNothingIsObservedUntilACallForTheWindowIsAnswered() throws {
    let source = FakeSource()
    let watch = ChangeWatch(log: makeLog(), source: source, own: 99)
    // A lease alone begins nothing, and what the tick sees of a window nobody asked about goes nowhere.
    watch.log.append(note(.moved, source: .poll), window: 10)
    XCTAssertEqual(source.calls, [])
    XCTAssertEqual(watch.log.windows, [])
    // A call for a window whose lease does not hold is refused, and begins nothing either.
    let error = refusal { _ = try watch.answer(window: 10, pid: 5, after: nil, timeout: 0, client: "a") { false } }
    XCTAssertEqual(error?.code, .notLeased)
    XCTAssertEqual(error?.extra["reason"] as? String, "not_watched")
    XCTAssertEqual(source.calls, [])
    XCTAssertEqual(watch.observed, [])
    XCTAssertEqual(watch.log.windows, [])
    // The first answered call begins the log and the observer, from now: it lists nothing.
    let first = try watch.answer(window: 10, pid: 5, after: nil, timeout: 0, client: "a") { true }
    XCTAssertTrue(first.entries.isEmpty)
    XCTAssertFalse(first.gap)
    XCTAssertEqual(source.calls, ["attach 5", "observe 10 of 5"])
    XCTAssertEqual(watch.observed, [5])
    // The next calls begin nothing more, and read what came since.
    watch.log.append(note(.value, element: 2), window: 10)
    // The lease may already be gone while the callback that removes its log is still queued.
    let ended = refusal { _ = try watch.answer(window: 10, pid: 5, after: first.seq, timeout: 0, client: "b") { false } }
    XCTAssertEqual(ended?.code, .notLeased)
    XCTAssertEqual(ended?.extra["reason"] as? String, "not_watched")
    let second = try watch.answer(window: 10, pid: 5, after: first.seq, timeout: 0, client: "a") { true }
    XCTAssertEqual(second.entries.map(\.kind), [.value])
    XCTAssertEqual(source.calls.count, 2)
    // A first call that brings a cursor (one from an earlier log) is told of the gap, and its log has begun.
    let stale = try watch.answer(window: 11, pid: 5, after: first.seq, timeout: 0, client: "a") { true }
    XCTAssertTrue(stale.gap)
    XCTAssertTrue(stale.entries.isEmpty)
    XCTAssertEqual(watch.log.windows.sorted(), [10, 11])
    XCTAssertFalse(try watch.answer(window: 11, pid: 5, after: stale.seq, timeout: 0, client: "a") { true }.gap)
  }

  func testHiddenWindowStopsObservingWhenItsLastListenerIsRemoved() throws {
    let watch = ChangeWatch(log: makeLog(), source: FakeSource(), own: 99)
    for client in ["a", "b"] {
      _ = try watch.answer(window: 10, pid: 5, after: nil, timeout: 0, client: client) { true }
    }
    watch.gone(client: "a", window: 10)
    XCTAssertEqual(watch.log.windows, [10])
    watch.gone(client: "b", window: 10)
    XCTAssertTrue(watch.log.windows.isEmpty)
    XCTAssertTrue(watch.observed.isEmpty)
  }

  func testAConnectionThatAsksAsTheLastOtherOneGoesOrIsRefusedKeepsTheLog() throws {
    let source = FakeSource()
    let watch = ChangeWatch(log: makeLog(), source: source, own: 99)
    var told: [String] = []
    watch.log.onDirty = { clients, _, _ in told += clients }
    let cursor = try watch.answer(window: 10, pid: 5, after: nil, timeout: 0, client: "a") { true }.seq
    watch.log.append(note(.value, element: 1), window: 10)
    XCTAssertEqual(told, ["a"])
    source.calls = []
    // "b" asks, and "a", the only one that had asked, goes away in the middle of that call: after the log was
    // looked up for "b" and before "b" is answered. `held` is asked exactly there, so the test acts from it.
    var asked = 0
    let reply = try watch.answer(window: 10, pid: 5, after: cursor, timeout: 0, client: "b") {
      asked += 1
      if asked == 2 { watch.gone(client: "a") }
      return true
    }
    XCTAssertEqual(asked, 2)
    // "b" counted as asking from its request on, so the log was kept for it: it is answered from the log "a"
    // began, with all of it, and is not told that a window whose lease holds is not watched.
    XCTAssertFalse(reply.gap)
    XCTAssertEqual(reply.entries.map(\.kind), [.value])
    XCTAssertEqual(source.calls, [])
    XCTAssertEqual(watch.log.windows, [10])
    XCTAssertEqual(watch.observed, [5])
    // Counted is not armed: "b" was told nothing before its own answer, and is told once after it.
    XCTAssertEqual(told, ["a"])
    watch.log.append(note(.focus, element: 2), window: 10)
    XCTAssertEqual(told, ["a", "b"])
    // The same when the other connection is refused for the window in that moment (its rules hide the app).
    asked = 0
    let again = try watch.answer(window: 10, pid: 5, after: reply.seq, timeout: 0, client: "c") {
      asked += 1
      if asked == 2 { watch.gone(client: "b", window: 10) }
      return true
    }
    XCTAssertEqual(again.entries.map(\.kind), [.focus])
    XCTAssertEqual(watch.log.windows, [10])
    XCTAssertEqual(source.calls, [])
    // With nobody else asking, the one that goes takes the log with it, as before.
    watch.gone(client: "c")
    XCTAssertEqual(watch.log.windows, [])
    XCTAssertEqual(watch.observed, [])
    XCTAssertEqual(source.calls, ["ignore 10 of 5", "detach 5"])
    // A window that has no log counts nobody.
    watch.log.ask(client: "c", window: 10)
    XCTAssertEqual(watch.log.windows, [])
  }

  func testALogEndsWhenTheLastConnectionThatAskedIsGone() throws {
    let source = FakeSource()
    let watch = ChangeWatch(log: makeLog(), source: source, own: 99)
    let cursor = try watch.answer(window: 10, pid: 5, after: nil, timeout: 0, client: "a") { true }.seq
    _ = try watch.answer(window: 10, pid: 5, after: nil, timeout: 0, client: "b") { true }
    _ = try watch.answer(window: 11, pid: 5, after: nil, timeout: 0, client: "b") { true }
    source.calls = []
    // "a" goes: "b" still asks about both windows.
    watch.gone(client: "a")
    XCTAssertEqual(source.calls, [])
    XCTAssertEqual(watch.log.windows.sorted(), [10, 11])
    // "b" goes: nobody asks any more, so nothing is logged and no app is observed.
    watch.gone(client: "b")
    XCTAssertEqual(watch.log.windows, [])
    XCTAssertEqual(watch.observed, [])
    XCTAssertEqual(source.calls.last, "detach 5")
    watch.gone(client: "b")   // told twice, nothing more is done
    // Whoever asks next begins anew, and a cursor from before is a gap.
    XCTAssertTrue(try watch.answer(window: 10, pid: 5, after: cursor, timeout: 0, client: "c") { true }.gap)
    // A connection counts as asking from its call on, whatever the answer armed: one that was left entries to
    // fetch has not been armed, and the log is kept for it when the other connection goes.
    for i in 0..<(ChangeLog.replyLimit + 2) { watch.log.append(note(.value, element: i), window: 10) }
    let start = try watch.answer(window: 10, pid: 5, after: nil, timeout: 0, client: "c") { true }.seq - (ChangeLog.replyLimit + 2)
    XCTAssertTrue(try watch.answer(window: 10, pid: 5, after: start, timeout: 0, client: "d") { true }.more)
    watch.gone(client: "c")
    XCTAssertEqual(watch.log.windows, [10])
    watch.gone(client: "d")
    XCTAssertEqual(watch.log.windows, [])
  }

  func testALeaseThatEndedWhileItsLogBeganLeavesNothingBehind() throws {
    let source = FakeSource()
    let watch = ChangeWatch(log: makeLog(), source: source, own: 99)
    // A stop, a locked screen or a client that went away can end a lease between the moment it was set and the
    // moment its log begins: the log is looked at again once it is begun.
    watch.watch(window: 10, pid: 5) { false }
    XCTAssertEqual(watch.log.windows, [])
    XCTAssertEqual(watch.observed, [])
    XCTAssertEqual(source.calls, ["attach 5", "observe 10 of 5", "ignore 10 of 5", "detach 5"])
    watch.log.append(note(.value, element: 1), window: 10)
    XCTAssertEqual(refusal { _ = try watch.log.read(window: 10, after: nil) }?.extra["reason"] as? String, "not_watched")
    // One that still holds keeps it.
    watch.watch(window: 10, pid: 5) { true }
    XCTAssertEqual(watch.log.windows, [10])
    XCTAssertEqual(watch.observed, [5])
  }

  /// The log is memory only: neither file that makes it writes anywhere, and neither puts a line in the helper's own log.
  func testNothingOfTheLogIsWrittenAnywhere() throws {
    let sources = URL(fileURLWithPath: "\(#filePath)").deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
      .appendingPathComponent("Sources")
    for name in ["ScreenCore/ChangeLog.swift", "clara-screen/AXWatch.swift"] {
      let source = try String(contentsOf: sources.appendingPathComponent(name), encoding: .utf8)
      for call in ["FileManager", "FileHandle", "write(", "UserDefaults", "NSLog", "print(", "log(\"", "OutputStream", "fopen"] {
        XCTAssertFalse(source.contains(call), "\(name) must not use \(call)")
      }
    }
  }

  /// The observers are a thin layer over accessibility, and tests replace them. What this holds of the live file is
  /// that it has no call that writes to an app, brings one forward or switches web accessibility on.
  func testSubscribingSendsAnAppNothingAPersonCouldNotice() throws {
    let file = URL(fileURLWithPath: "\(#filePath)").deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
      .appendingPathComponent("Sources/clara-screen/AXWatch.swift")
    let source = try String(contentsOf: file, encoding: .utf8)
    XCTAssertTrue(source.contains("AXObserverCreate"))
    for call in ["AXUIElementSetAttributeValue", "AXUIElementPerformAction", "enableWebAccessibility", "activate", "CGEvent",
                 "AXManualAccessibility\" as CFString, kCFBoolean", "kAXFocusedAttribute as CFString", "kAXValueAttribute", "kAXSelectedTextAttribute",
                 "NSPasteboard", "FileHandle", "write(to", "FileManager"] {
      XCTAssertFalse(source.contains(call), "AXWatch.swift must not use \(call)")
    }
  }
}
