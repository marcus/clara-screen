import AppKit
import XCTest
@testable import clara_screen

final class AppLookupTests: XCTestCase {
  /// The test runner is no app of its own, so any app that runs beside it stands in.
  private func anApp() throws -> NSRunningApplication {
    try XCTUnwrap(NSWorkspace.shared.runningApplications.first { $0.processIdentifier > 0 && !$0.isTerminated })
  }

  func testAnAppTheLookupMissesForAMomentIsFoundInTheWorkspaceList() throws {
    let app = try anApp(), pid = app.processIdentifier
    XCTAssertEqual(Windows.app(pid, lookup: { _ in nil }, running: { [app] }), app)
    XCTAssertNil(Windows.app(pid + 1, lookup: { _ in nil }, running: { [app] }), "never another process's app")
    XCTAssertNil(Windows.app(pid, lookup: { _ in nil }, running: { [] }))
  }

  func testTheWorkspaceListIsNotReadWhereTheLookupAnswers() throws {
    let app = try anApp()
    XCTAssertEqual(Windows.app(app.processIdentifier, lookup: { _ in app }, running: { XCTFail("read"); return [] }), app)
  }
}
