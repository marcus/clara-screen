import XCTest
@testable import ScreenCore

/// The windows an agent opened itself: counted against its cap, marked for it alone, and forgotten when they go.
final class WindowLedgerTests: XCTestCase {
  func own(_ window: UInt32, _ agent: String = "agent-a", pid: Int32 = 500, at seconds: TimeInterval = 0) -> OwnedWindow {
    OwnedWindow(window: window, agent: agent, pid: pid, bundle: "com.example.Browser", scripting: .number(Int32(window)), opened: Date(timeIntervalSince1970: seconds))
  }

  func testPlacesAreCountedWithTheWindowsThatAreBeingOpened() {
    let ledger = WindowLedger()
    XCTAssertEqual(WindowLedger.defaultCap, 3)
    XCTAssertTrue(ledger.reserve(agent: "agent-a", cap: 2))
    XCTAssertTrue(ledger.reserve(agent: "agent-a", cap: 2))
    XCTAssertFalse(ledger.reserve(agent: "agent-a", cap: 2), "two opens at once cannot both take the last place")
    XCTAssertTrue(ledger.reserve(agent: "agent-b", cap: 1), "another agent has places of its own")
    // A place no window came of is given back; a window uses its place up.
    ledger.release(agent: "agent-a")
    ledger.record(own(7))
    XCTAssertTrue(ledger.reserve(agent: "agent-a", cap: 2))
    XCTAssertFalse(ledger.reserve(agent: "agent-a", cap: 2))
    ledger.release(agent: "agent-a")
    ledger.record(own(8, at: 1))
    XCTAssertFalse(ledger.reserve(agent: "agent-a", cap: 2), "two windows are two places")
    XCTAssertTrue(ledger.reserve(agent: "agent-a", cap: 3), "a caller with a higher cap has a place left")
    ledger.release(agent: "agent-a")
    ledger.release(agent: "agent-a")   // one more than was taken changes nothing
    XCTAssertTrue(ledger.reserve(agent: "agent-a", cap: 3))
    XCTAssertFalse(ledger.reserve(agent: "agent-a", cap: 3))
  }

  func testWindowIsItsOpenersOnlyInTheProcessThatOpenedIt() {
    let ledger = WindowLedger()
    ledger.record(own(7, pid: 500))
    XCTAssertEqual(ledger.owner(of: 7, pid: 500), "agent-a")
    XCTAssertNil(ledger.owner(of: 7, pid: 501), "a window number another process was given since is nobody's")
    XCTAssertNil(ledger.owner(of: 8, pid: 500))
    XCTAssertEqual(ledger.entry(7)?.bundle, "com.example.Browser")
  }

  func testListCarriesAMarkOfTheOpenerAndNeverItsId() {
    // The SHA-256 of the id, in hexadecimal: core computes the same for its own caller (openerMark).
    XCTAssertEqual(WindowLedger.mark(of: "agent-a"), "a51d7389ba2cb760d233154216317fcee00e2065e3dc42efacfebbc8a53b6ef0")
    XCTAssertEqual(WindowLedger.mark(of: "Agent \"B\"\n"), "2849cfbe9e343bf436f9bdab020c205d12c4a649d231b785b415d09b2c989b48")
    // Two ids that read the same once shortened are two marks.
    let long = String(repeating: "session-0123456789-", count: 3)
    XCTAssertNotEqual(WindowLedger.mark(of: long + "agent-a"), WindowLedger.mark(of: long + "agent-b"))
    XCTAssertEqual(Agent.shown(long + "agent-a"), Agent.shown(long + "agent-b"))
    let ledger = WindowLedger()
    ledger.record(own(7, pid: 500))
    XCTAssertEqual(ledger.mark(of: 7, pid: 500), WindowLedger.mark(of: "agent-a"))
    XCTAssertNil(ledger.mark(of: 7, pid: 501))
    XCTAssertNil(ledger.mark(of: 8, pid: 500))
  }

  func testWindowsOfAnAgentComeOldestFirst() {
    let ledger = WindowLedger()
    ledger.record(own(9, at: 3))
    ledger.record(own(4, at: 1))
    ledger.record(own(6, at: 1))
    ledger.record(own(5, "agent-b", at: 2))
    XCTAssertEqual(ledger.windows(of: "agent-a").map(\.window), [4, 6, 9])
    XCTAssertEqual(ledger.windows(of: "agent-b").map(\.window), [5])
    XCTAssertEqual(ledger.windows(of: "agent-c").map(\.window), [])
    XCTAssertEqual(Set(ledger.all.map(\.window)), [4, 5, 6, 9])
  }

  func testClosedWindowsAreForgottenAndFreeTheirPlaces() {
    let ledger = WindowLedger()
    ledger.record(own(7))
    ledger.record(own(8, at: 1))
    ledger.record(own(9, "agent-b", pid: 600))
    XCTAssertEqual(ledger.forget(7)?.window, 7)
    XCTAssertNil(ledger.forget(7))
    // The person closed 8, and the browser that had 9 quit: the window number went to another process.
    let gone = ledger.prune { $0.window == 9 ? $0.pid == 601 : $0.window != 8 }
    XCTAssertEqual(Set(gone.map(\.window)), [8, 9])
    XCTAssertTrue(ledger.all.isEmpty)
    XCTAssertTrue(ledger.reserve(agent: "agent-a", cap: 1))
    XCTAssertTrue(ledger.prune { _ in false }.isEmpty, "nothing left to forget")
  }

  func testWindowRecordedAgainWhileTheOthersAreLookedAtIsKept() {
    let ledger = WindowLedger()
    ledger.record(own(7))
    // While window 7 is found gone, the same number is recorded again for a new window.
    let gone = ledger.prune { w in
      ledger.record(self.own(7, "agent-b", pid: 700, at: 5))
      return false
    }
    XCTAssertTrue(gone.isEmpty)
    XCTAssertEqual(ledger.owner(of: 7, pid: 700), "agent-b")
  }
}
