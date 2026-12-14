import XCTest
@testable import clara_screen

final class HiddenAppsTests: XCTestCase {
  func testARequestsRulesReplaceTheOnesBeforeThemWhole() {
    let apps = HiddenApps()
    XCTAssertTrue(apps.contains("com.apple.Passwords"), "the built-in list holds before any client has spoken")
    apps.update(hidden: ["com.example.Notes"], visible: ["com.apple.passwords"])
    XCTAssertTrue(apps.contains("COM.EXAMPLE.notes"))
    XCTAssertFalse(apps.contains("com.apple.Passwords"), "the owner's rule opens a default")
    // The next client says nothing about Passwords, so it is hidden again and not left open by the one before.
    apps.update(hidden: ["com.example.Mail"], visible: [])
    XCTAssertTrue(apps.contains("com.apple.Passwords"))
    XCTAssertFalse(apps.contains("com.example.Notes"))
    XCTAssertTrue(apps.current.isHidden("com.example.mail"))
  }
}
