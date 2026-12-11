import XCTest
import ScreenCore

final class GrantWatchTests: XCTestCase {
  func testDoctorReadsGrantBeforeTickStartsOneTap() {
    var granted = false
    let watch = GrantWatch { (granted, false) }
    var running = false, starts = 0, announcements = 0
    func tick() {
      watch.tick(tapRunning: running, startTap: { starts += 1; running = true }) { grants in
        XCTAssertTrue(grants.ax)
        announcements += 1
      }
    }

    tick()
    granted = true
    XCTAssertTrue(watch.read().ax) // Doctor's hello
    tick()
    tick()
    XCTAssertEqual(starts, 1)
    XCTAssertEqual(announcements, 1)
  }

  func testFailedStartupRetriesWithUnchangedGrants() {
    let watch = GrantWatch { (true, false) }
    var starts = 0, running = false
    for _ in 0..<3 {
      watch.tick(tapRunning: running, startTap: { starts += 1; running = starts == 2 }) { _ in
        XCTFail("The grant did not change")
      }
    }
    XCTAssertEqual(starts, 2)
    XCTAssertTrue(running)
  }
}
