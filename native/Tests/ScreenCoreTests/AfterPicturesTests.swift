import XCTest
@testable import ScreenCore

/// The pictures taken after acts in the helper's own folder: their names, and which go over the ceiling.
final class AfterPicturesTests: XCTestCase {
  /// A picture taken after an act at `seconds` since 1970. The times here are ones a Double holds exactly, with
  /// their milliseconds: whole seconds, eighths of one, and one part in 1024.
  func after(_ seconds: TimeInterval, id: String = "6F1C2B7E-0A4D-4C1B-9E55-2D8A7C3F1B90") -> String {
    AfterPictures.name(at: Date(timeIntervalSince1970: seconds), id: UUID(uuidString: id)!)
  }
  /// Looks in the helper's folder, as the helper names them.
  let looks = ["0B8D0C1A-7E21-4F0B-9C6D-3A5E9F2D4C11.jpg", "3C2A9E77-5B10-4D8E-8F31-6A0B7C9D2E45.jpg", "A0000000-0000-4000-8000-000000000001.jpg"]

  func testANameHoldsItsTimeAtAFixedWidthAndEightDigitsOfItsId() {
    XCTAssertEqual(after(1_700_000_000.125), "after-1700000000125-6f1c2b7e.jpg")
    XCTAssertEqual(after(1_700_000_000.125, id: "0B8D0C1A-7E21-4F0B-9C6D-3A5E9F2D4C11"), "after-1700000000125-0b8d0c1a.jpg")
    XCTAssertEqual(after(1), "after-0000000001000-6f1c2b7e.jpg", "a short time is filled up to thirteen digits")
    XCTAssertEqual(after(0.5), "after-0000000000500-6f1c2b7e.jpg")
    XCTAssertEqual(after(1 + 1.0 / 1024), "after-0000000001000-6f1c2b7e.jpg", "a part of a millisecond is cut, not rounded up")
    XCTAssertEqual(after(-5), "after-0000000000000-6f1c2b7e.jpg", "a time before 1970 is the first there is")
    XCTAssertEqual(after(1e12), "after-9999999999999-6f1c2b7e.jpg", "a time past thirteen digits is the last there is")
    for name in [after(1_700_000_000.125), after(1), after(-5), after(1e12)] {
      XCTAssertTrue(AfterPictures.isName(name), name)
      XCTAssertEqual(name.count, 32, name)
    }
  }

  func testNamesSortByAge() {
    let times: [TimeInterval] = [0.5, 1, 9.5, 10, 99_999, 1_000_000, 1_700_000_000.125, 1_700_000_000.25, 1_700_000_001, 2_000_000_000]
    let byAge = times.map { after($0) }
    XCTAssertEqual(byAge.reversed().sorted(), byAge)
    XCTAssertEqual(Set(byAge).count, times.count)
    // Two of one millisecond differ by their ids, and both are older than the next millisecond.
    let one = after(5, id: "FFFFFFFF-0A4D-4C1B-9E55-2D8A7C3F1B90"), other = after(5, id: "00000000-0A4D-4C1B-9E55-2D8A7C3F1B90")
    XCTAssertEqual([after(5.125), one, other].sorted(), [other, one, after(5.125)])
  }

  func testOnlyANameOfThatShapeIsAPictureAfterAnAct() {
    XCTAssertTrue(AfterPictures.isName("after-1700000000125-6f1c2b7e.jpg"))
    XCTAssertTrue(AfterPictures.isName("after-0000000000000-00000000.jpg"))
    for look in looks { XCTAssertFalse(AfterPictures.isName(look), look) }
    let others = [
      "after-1700000000125-6f1c2b7e.jpg.tmp", "after-1700000000125-6f1c2b7e.jpeg", "after-1700000000125-6f1c2b7e.JPG",
      "after-1700000000125-6F1C2B7E.jpg", "after-1700000000125-6f1c2b7g.jpg", "after-1700000000125-6f1c2b7.jpg",
      "after-1700000000125-6f1c2b7ee.jpg", "after-170000000012-6f1c2b7e.jpg", "after-17000000001250-6f1c2b7e.jpg",
      "after-170000000012x-6f1c2b7e.jpg", "after-1700000000125_6f1c2b7e.jpg", "after_1700000000125-6f1c2b7e.jpg",
      "After-1700000000125-6f1c2b7e.jpg", "xafter-1700000000125-6f1c2b7e.jpg", "after-1700000000125-6f1c2b7e",
      "after-\u{0661}700000000125-6f1c2b7e.jpg", "after-\u{0661}00000000125-6f1c2b7e.jpg", "after-", "after-.jpg", ".jpg", "",
    ]
    for name in others { XCTAssertFalse(AfterPictures.isName(name), name) }
  }

  func testOverTheCeilingTheOldestPicturesAfterActsGoAndNeverALook() {
    let pictures = [1, 2, 3, 4, 5].map { after(TimeInterval($0)) }
    let others = looks + [pictures[0] + ".tmp", "after-1700000000125-6F1C2B7E.jpg", "notes.txt"]
    // The folder's listing comes in no order.
    let names = [pictures[3], others[0], pictures[0], others[4], pictures[4], others[1], pictures[2], others[3], pictures[1], others[2], others[5]]
    XCTAssertEqual(AfterPictures.over(names, ceiling: 2), [pictures[0], pictures[1], pictures[2]], "the oldest, oldest first")
    XCTAssertEqual(AfterPictures.over(names, ceiling: 4), [pictures[0]])
    XCTAssertEqual(AfterPictures.over(names, ceiling: 5), [], "at the ceiling nothing goes")
    XCTAssertEqual(AfterPictures.over(names, ceiling: 6), [])
    XCTAssertEqual(AfterPictures.over(names, ceiling: 0), pictures, "every picture after an act, and still nothing else")
    XCTAssertEqual(AfterPictures.over(names, ceiling: -3), pictures, "a ceiling under zero is zero")
    XCTAssertEqual(AfterPictures.over(others, ceiling: 0), [], "a folder with none of them")
    XCTAssertEqual(AfterPictures.over([], ceiling: 0), [])
    // Looks are not counted either: any number of them leaves the pictures after acts as they are.
    let many = (0..<600).map { _ in UUID().uuidString + ".jpg" }
    XCTAssertEqual(AfterPictures.over(many + [pictures[1], pictures[0]], ceiling: 2), [])
    XCTAssertEqual(AfterPictures.over(many + [pictures[1], pictures[0]], ceiling: 1), [pictures[0]])
  }

  func testTheCeilingIsFiveHundred() {
    XCTAssertEqual(AfterPictures.ceiling, 500)
    let full = (0..<500).map { after(TimeInterval($0)) }
    XCTAssertEqual(AfterPictures.over(full), [], "five hundred are kept")
    XCTAssertEqual(AfterPictures.over(full + [after(500)]), [full[0]], "one more, and the oldest goes")
    let more = full + [after(500), after(501), after(502)]
    XCTAssertEqual(AfterPictures.over(more + looks), Array(full[0..<3]), "three more, and the three oldest go")
  }
}
