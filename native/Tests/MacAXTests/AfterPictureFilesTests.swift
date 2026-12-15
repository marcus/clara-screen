import ScreenCore
import XCTest
@testable import clara_screen

/// The files of the pictures taken after acts: where the helper puts one, and what it removes over the ceiling.
final class AfterPictureFilesTests: XCTestCase {
  func testThePathTheHelperChoosesSaysWhichPictureFollowsAnAct() {
    let id = UUID(uuidString: "6F1C2B7E-0A4D-4C1B-9E55-2D8A7C3F1B90")!, at = Date(timeIntervalSince1970: 1_700_000_000.125)
    let after = Capture.ownPath(after: true, at: at, id: id), look = Capture.ownPath(after: false, at: at, id: id)
    XCTAssertEqual(after, Capture.shotsDir + "/after-1700000000125-6f1c2b7e.jpg")
    XCTAssertEqual(look, Capture.shotsDir + "/6F1C2B7E-0A4D-4C1B-9E55-2D8A7C3F1B90.jpg", "a look is named as it always was")
    XCTAssertTrue(AfterPictures.isName((after as NSString).lastPathComponent))
    XCTAssertFalse(AfterPictures.isName((look as NSString).lastPathComponent))
    // With nothing said of the time and the id, each picture has a name of its own, of its own kind.
    let two = [Capture.ownPath(after: true), Capture.ownPath(after: true)].map { ($0 as NSString).lastPathComponent }
    XCTAssertTrue(two.allSatisfy(AfterPictures.isName), "\(two)")
    XCTAssertNotEqual(two[0], two[1])
    XCTAssertFalse(AfterPictures.isName((Capture.ownPath(after: false) as NSString).lastPathComponent))
    // Both kinds are paths a capture may be written to.
    for path in [after, look] {
      XCTAssertEqual(ScreenCore.Shot.outPath(path, home: NSHomeDirectory(), temp: NSTemporaryDirectory()), (path as NSString).standardizingPath)
    }
  }

  func testOverTheCeilingTheOldestPicturesAfterActsAreRemovedAndNothingElse() throws {
    let fm = FileManager.default
    let dir = fm.temporaryDirectory.appendingPathComponent("clara-screen-after-\(UUID().uuidString)").path
    try fm.createDirectory(atPath: dir, withIntermediateDirectories: true)
    defer { try? fm.removeItem(atPath: dir) }
    func write(_ name: String) { XCTAssertTrue(fm.createFile(atPath: dir + "/" + name, contents: Data([0xFF, 0xD8, 0xFF, 0xD9])), name) }
    func there() -> [String] { ((try? fm.contentsOfDirectory(atPath: dir)) ?? []).sorted() }

    let pictures = [1, 2, 3, 4, 5].map { AfterPictures.name(at: Date(timeIntervalSince1970: TimeInterval($0)), id: UUID()) }
    // Two looks, a picture whose writing was cut short, and a file that is no picture.
    let others = ["0B8D0C1A-7E21-4F0B-9C6D-3A5E9F2D4C11.jpg", "3C2A9E77-5B10-4D8E-8F31-6A0B7C9D2E45.jpg", pictures[0] + ".tmp", "notes.txt"]
    // Written newest first: the order goes by the names, not by when a file came.
    for name in Array(pictures.reversed()) + others { write(name) }

    Capture.holdAfterPictures(in: dir, ceiling: 2)
    XCTAssertEqual(there(), (Array(pictures[3...]) + others).sorted(), "the three oldest went, and nothing else")
    Capture.holdAfterPictures(in: dir, ceiling: 2)
    XCTAssertEqual(there(), (Array(pictures[3...]) + others).sorted(), "with none over, none goes")

    // One more is written: the oldest of those kept goes for it.
    let newest = AfterPictures.name(at: Date(timeIntervalSince1970: 6), id: UUID())
    write(newest)
    Capture.holdAfterPictures(in: dir, ceiling: 2)
    XCTAssertEqual(there(), ([pictures[4], newest] + others).sorted())

    // The helper's own ceiling is far above three files.
    Capture.holdAfterPictures(in: dir)
    XCTAssertEqual(there(), ([pictures[4], newest] + others).sorted())

    // Down to none: the looks and the other files are still there.
    Capture.holdAfterPictures(in: dir, ceiling: 0)
    XCTAssertEqual(there(), others.sorted())

    // A folder that is not there holds nothing, and that is no error.
    Capture.holdAfterPictures(in: dir + "/none", ceiling: 0)
    XCTAssertFalse(fm.fileExists(atPath: dir + "/none"))
  }
}
