import ScreenCore
import XCTest
@testable import clara_screen

/// The app that setup or a relaunch opens starts with a named environment. `open` hands its own environment on
/// to the app, and this process may have been started by any program, so `open` is given none of it.
final class SetupOpenerTests: XCTestCase {
  private let app = URL(fileURLWithPath: "/Applications/Clara Screen.app", isDirectory: true)

  func testAppIsOpenedWithANamedEnvironmentAndNothingThisProcessCarries() {
    // A token, the helper's own switch and a variable that steers a runtime, as a host might carry them.
    let carried = ["FERRY_TIMETABLE_API_TOKEN": "not-a-real-token", "CLARA_SCREEN_NO_PROMPT": "1", "NODE_OPTIONS": "--require /tmp/ferry-planted.js"]
    for (name, value) in carried { setenv(name, value, 1) }
    defer { for name in carried.keys { unsetenv(name) } }
    // Each is made and never started: starting one would open the app.
    let setup = SetupDiagnostics.opener(bundle: app)
    XCTAssertEqual(setup.executableURL?.path, "/usr/bin/open")
    XCTAssertEqual(setup.arguments, ["/Applications/Clara Screen.app", "--args", "--show-setup"])
    // The copy that takes over once this instance has quit.
    let relaunch = SetupDiagnostics.opener(after: 4242, bundle: app)
    XCTAssertEqual(relaunch.executableURL?.path, "/usr/bin/open")
    XCTAssertEqual(relaunch.arguments, ["-n", "/Applications/Clara Screen.app", "--args", "--resume-setup", "4242"])
    for process in [setup, relaunch] {
      XCTAssertEqual(process.environment, ChildEnvironment.named())
      for name in carried.keys { XCTAssertNil(process.environment?[name], name) }
      XCTAssertFalse(process.isRunning)
    }
  }
}
