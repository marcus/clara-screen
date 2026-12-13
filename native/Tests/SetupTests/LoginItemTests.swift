import AppKit
import ScreenCore
import ServiceManagement
import XCTest
@testable import clara_screen

// Tests drive the service synchronously, including simulated changes in System Settings.
private final class TestService: LoginService, @unchecked Sendable {
  var status: SMAppService.Status = .notRegistered
  var registration: SMAppService.Status = .enabled
  var denyLaunch = false
  var changes: [Bool] = []

  func register() throws {
    changes.append(true)
    status = registration
    if denyLaunch { throw CocoaError(.fileWriteNoPermission) }
  }

  func unregister() throws {
    changes.append(false)
    status = .notRegistered
  }
}

final class LoginItemTests: XCTestCase {
  private let service = TestService()
  private let app = URL(fileURLWithPath: "/Applications/Clara Screen.app", isDirectory: true)

  func testStandaloneWithoutCLIOrActiveAgentRegistersOnce() throws {
    let login = LoginItem(service: service, bundle: app, agent: .inactive)
    XCTAssertEqual(login.status, .disabled)
    try SetupDiagnostics.setLogin(false, loginItem: login)
    try SetupDiagnostics.setLogin(true, loginItem: login)
    XCTAssertEqual(login.status, .enabled)
    try SetupDiagnostics.setLogin(true, loginItem: login)
    try SetupDiagnostics.setLogin(false, loginItem: login)
    try SetupDiagnostics.setLogin(false, loginItem: login)
    XCTAssertEqual(login.status, .disabled)
    XCTAssertEqual(service.changes, [true, false])
  }

  func testFreshAppCanRegisterWhenServiceIsNotFound() throws {
    service.status = .notFound
    let login = LoginItem(service: service, bundle: app, agent: .notInstalled)
    XCTAssertEqual(login.status, .disabled)
    try login.setEnabled(true)
    XCTAssertEqual(login.status, .enabled)
    XCTAssertEqual(service.changes, [true])
  }

  @MainActor func testInitialStatusAndActivationReflectApprovalImmediately() throws {
    let login = LoginItem(service: service, bundle: app, agent: .notInstalled)
    service.registration = .requiresApproval
    try login.setEnabled(true)
    let controller = SetupController(watch: GrantWatch { (false, false) }, checkAtLaunch: false,
                                     explicitSetup: false, loginItem: login)
    XCTAssertEqual(controller.state.launchAtLogin, .requiresApproval)
    service.status = .enabled
    controller.applicationDidBecomeActive(Notification(name: NSApplication.didBecomeActiveNotification))
    XCTAssertEqual(controller.state.launchAtLogin, .enabled)
    XCTAssertEqual(service.changes, [true])
  }

  func testPendingRegistrationCanBeCancelledAndRealErrorsSurface() throws {
    let login = LoginItem(service: service, bundle: app, agent: .notInstalled)
    service.registration = .requiresApproval
    service.denyLaunch = true
    try login.setEnabled(true)
    XCTAssertEqual(login.status, .requiresApproval)
    try login.setEnabled(true)
    try login.setEnabled(false)
    XCTAssertEqual(login.status, .disabled)
    XCTAssertEqual(service.changes, [true, false])
    service.registration = .notRegistered
    XCTAssertThrowsError(try login.setEnabled(true))
  }

  func testManagedAndUnavailableCopiesCannotChangeLogin() {
    let managed = LoginItem(service: service, bundle: app, agent: .running)
    XCTAssertEqual(managed.status, .managed)
    XCTAssertThrowsError(try managed.setEnabled(true))
    for path in ["clara-screen", "/Volumes/Installer/Clara Screen.app", "/AppTranslocation/id/Clara Screen.app"] {
      let item = LoginItem(service: service, bundle: URL(fileURLWithPath: path), agent: .notInstalled)
      XCTAssertEqual(item.status, .unavailable)
      XCTAssertThrowsError(try item.setEnabled(true))
    }
    XCTAssertTrue(service.changes.isEmpty)
  }
}
