import XCTest
import ScreenCore
@testable import clara_screen

/// A request is judged by the app rules it states. The helper keeps none of them.
final class HiddenAppsTests: XCTestCase {
  private func request(hidden: [String]? = nil, visible: [String]? = nil) -> Request {
    var fields: JSON = ["op": "windows"]
    if let hidden { fields["hidden_bundles"] = hidden }
    if let visible { fields["visible_bundles"] = visible }
    return Request(fields)
  }
  private let builtIn = ["com.1password.1password", "com.agilebits.onepassword7", "com.apple.Passwords", "com.apple.keychainaccess"]

  func testARequestIsJudgedByTheRulesItStatesAndTheNextOneByItsOwn() {
    let apps = HiddenApps()
    apps.judging(request(hidden: ["com.example.Notes", "com.example.tools.*"], visible: ["com.example.tools.grep"])) {
      XCTAssertTrue(apps.contains("COM.EXAMPLE.notes"))
      XCTAssertTrue(apps.contains("com.example.tools.vault"))
      XCTAssertFalse(apps.contains("com.example.tools.Grep"), "its own visible rule names the app more exactly")
      XCTAssertTrue(apps.contains("com.apple.Passwords"))
    }
    // The next request states no rules at all. It is judged by the built-in list alone, not by the one before it.
    apps.judging(request()) {
      XCTAssertFalse(apps.contains("com.example.Notes"))
      XCTAssertFalse(apps.contains("com.example.tools.vault"))
      XCTAssertTrue(apps.contains("com.apple.Passwords"))
    }
    // So is anything outside a request: a timer, the event tap.
    XCTAssertFalse(apps.contains("com.example.Notes"))
    XCTAssertTrue(apps.current.isHidden("com.1password.1password"))
  }

  func testNoRequestOpensTheBuiltInListForItselfOrForTheNext() {
    let apps = HiddenApps()
    apps.judging(request(hidden: [], visible: ["com.1password.*", "com.agilebits.*", "com.apple.Passwords", "com.apple.keychainaccess", "com.*"])) {
      for id in builtIn { XCTAssertTrue(apps.contains(id), id) }
    }
    apps.judging(request()) { for id in builtIn { XCTAssertTrue(apps.contains(id), id) } }
    for id in builtIn { XCTAssertTrue(apps.contains(id), id) }
  }

  func testTwoClientsAtOnceEachSeeTheirOwnRulesOnly() {
    // Requests are handled at the same time, a thread each. The first is still being handled while the second
    // comes and goes with other rules, and neither sees the other's.
    let apps = HiddenApps()
    let first = request(hidden: ["com.example.Notes"])
    let second = request(hidden: ["com.example.Mail"], visible: ["com.example.Notes"])
    let firstIsIn = DispatchSemaphore(value: 0), secondIsDone = DispatchSemaphore(value: 0), both = DispatchGroup()
    let lock = NSLock()
    var seen: [String: [Bool]] = [:]
    let look = { [apps.contains("com.example.Notes"), apps.contains("com.example.Mail"), apps.contains("com.apple.Passwords")] }
    DispatchQueue.global().async(group: both) {
      apps.judging(first) {
        let before = look()
        firstIsIn.signal()
        secondIsDone.wait()
        let after = look()
        lock.withLock { seen["first before"] = before; seen["first after"] = after }
      }
    }
    DispatchQueue.global().async(group: both) {
      firstIsIn.wait()
      apps.judging(second) { let now = look(); lock.withLock { seen["second"] = now } }
      secondIsDone.signal()
    }
    XCTAssertEqual(both.wait(timeout: .now() + 10), .success)
    XCTAssertEqual(seen["first before"], [true, false, true])
    XCTAssertEqual(seen["second"], [false, true, true])
    XCTAssertEqual(seen["first after"], [true, false, true], "the second client's rules did not replace the first's")
  }

  func testWorkARequestLeavesRunningKeepsThatRequestsRules() {
    let apps = HiddenApps()
    var later: (() -> Void)?
    var seen: [Bool] = []
    apps.judging(request(hidden: ["com.example.Notes"])) {
      later = apps.carrying { seen = [apps.contains("com.example.Notes"), apps.contains("com.example.Mail")] }
    }
    // It runs after its request ended, on another thread that is handling another client's request.
    let other = request(hidden: ["com.example.Mail"])
    let done = DispatchSemaphore(value: 0)
    DispatchQueue.global().async {
      apps.judging(other) { later?() }
      done.signal()
    }
    XCTAssertEqual(done.wait(timeout: .now() + 10), .success)
    XCTAssertEqual(seen, [true, false])
  }
}
