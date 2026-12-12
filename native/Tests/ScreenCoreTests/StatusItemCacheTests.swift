import XCTest
@testable import ScreenCore

final class StatusItemCacheTests: XCTestCase {
  private let start = Date(timeIntervalSince1970: 100)
  private var cache = StatusItemCache()

  private func scan(_ running: [pid_t], at seconds: Double) -> StatusItemCache.Scan {
    cache.select(running: running, systemHosts: [1], now: start.addingTimeInterval(seconds))
  }

  func testNewProcessesAreAskedImmediatelyAndOnlyMissesAreSkipped() {
    let initial = scan([2, 3, 1], at: 0)
    XCTAssertEqual(initial.pids, [1, 2, 3])
    cache.record(initial, found: [3])
    let next = scan([2, 3, 4, 5, 1], at: 1)
    XCTAssertEqual(next.pids, [1, 3, 4, 5])
    cache.record(next, found: [4])
    XCTAssertEqual(scan([2, 3, 4, 5, 1], at: 2).pids, [1, 3, 4])
  }

  func testIncrementalReadsDoNotPostponeTheFullScan() {
    cache.record(scan([2, 3], at: 0), found: [3])
    cache.record(scan([2, 3, 4], at: 29), found: [3, 4])
    let full = scan([2, 3, 4], at: 30)
    XCTAssertEqual(full.pids, [2, 3, 4])
    cache.record(full, found: [2])
    XCTAssertEqual(scan([2, 3, 4], at: 31).pids, [2])
  }

  func testProcessExitAndLateAnswersDoNotHideAReusedPid() {
    cache.record(scan([2, 3], at: 0), found: [3])
    let slow = scan([2, 3, 4], at: 1)
    cache.record(scan([4], at: 2), found: [4])
    cache.record(slow, found: [3])
    XCTAssertEqual(scan([2, 3, 4], at: 3).pids, [2, 3, 4])
  }

  func testLaunchingAppAndUnfinishedScanCannotCacheAMiss() {
    cache.record(scan([2], at: 0), found: [])
    let pending = scan([2, 3], at: 1)
    XCTAssertEqual(scan([2, 3], at: 2).pids, [3])
    cache.record(pending, found: [], launching: [3])
    let ready = scan([2, 3], at: 3)
    XCTAssertEqual(ready.pids, [3])
    cache.record(ready, found: [3])
    XCTAssertEqual(scan([2, 3], at: 4).pids, [3])
  }
}
