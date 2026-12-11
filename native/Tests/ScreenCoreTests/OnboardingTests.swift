import XCTest
import ScreenCore

final class OnboardingTests: XCTestCase {
  func testGrantDuringSetupNeedsRestartUntilRunningHelperAgrees() {
    var state = OnboardingState(command: "clara-screen")
    state.update(running: (false, false), fresh: (false, false))
    XCTAssertEqual(state.accessibility, .missing)
    XCTAssertEqual(state.screenRecording, .missing)
    state.update(running: (true, false), fresh: (true, true))
    XCTAssertEqual(state[.accessibility], .granted)
    XCTAssertEqual(state[.screenRecording], .restartNeeded)
    state.helperConnected = true
    state.cli = .ready
    state.mcp = .ready
    XCTAssertFalse(state.ready)
    state.update(running: (true, true), fresh: (true, true))
    XCTAssertTrue(state.ready) // Automation and a LaunchAgent are optional for the menu app.
    state.update(running: (true, true), fresh: (true, false))
    XCTAssertEqual(state.screenRecording, .stale)
    XCTAssertFalse(state.ready)
    state.update(running: (false, false), fresh: (false, false))
    XCTAssertEqual(state.screenRecording, .stale)
    XCTAssertEqual(state.accessibility, .stale)
  }

  func testPreviousGrantAndFailedProbe() {
    var state = OnboardingState(command: "clara-screen", launchAgent: .inactive)
    state.update(running: (false, false), fresh: (false, false), previouslyGranted: (true, true))
    XCTAssertEqual(state.accessibility, .stale)
    XCTAssertEqual(state.screenRecording, .stale)
    state.update(running: (false, false), fresh: nil)
    XCTAssertEqual(state.screenRecording, .unknown)
    XCTAssertEqual(state.accessibility, .unknown)
    state.update(running: (false, true), fresh: (true, true))
    XCTAssertEqual(state.accessibility, .granted)
    XCTAssertEqual(state.screenRecording, .granted)
    XCTAssertEqual(state.launchAgent, .inactive)
  }

  func testReadinessRequiresWorkingTransportsAndHelper() {
    var state = OnboardingState(command: "clara-screen", launchAgent: .running)
    state.update(running: (true, true), fresh: (true, true))
    state.cli = .ready
    state.mcp = .unavailable
    state.helperConnected = true
    XCTAssertFalse(state.ready)
    state.mcp = .ready
    XCTAssertTrue(state.ready)
    state.helperConnected = false
    XCTAssertFalse(state.ready)
  }

  func testSnippetsQuotePathsForEachClient() throws {
    let path = "/A 'quoted' \"folder\"/clara-screen"
    XCTAssertNil(OnboardingState(command: "clara-screen").snippets["Install CLI"])
    let snippets = OnboardingState(command: path, bundled: true).snippets
    XCTAssertTrue(try XCTUnwrap(snippets["Install CLI"]).hasSuffix("' install-cli"))
    for client in ["Claude Code", "Codex", "CLI"] {
      XCTAssertTrue(try XCTUnwrap(snippets[client]).contains("'\\''quoted'\\''"))
    }
    XCTAssertTrue(try XCTUnwrap(snippets["Claude Code"]).hasSuffix(" mcp --profile readonly --caller claude-code"))
    XCTAssertTrue(try XCTUnwrap(snippets["Codex"]).hasSuffix(" mcp --profile readonly --caller codex"))
    let cursor = try JSONSerialization.jsonObject(with: Data(XCTUnwrap(snippets["Cursor"]).utf8)) as? JSON
    let servers = cursor?["mcpServers"] as? JSON
    let generic = try JSONSerialization.jsonObject(with: Data(XCTUnwrap(snippets["Generic MCP"]).utf8)) as? JSON
    for (server, caller) in [(generic, "mcp-client"), (servers?["clara-screen"] as? JSON, "cursor")] {
      XCTAssertEqual(server?["command"] as? String, path)
      XCTAssertEqual(server?["args"] as? [String], ["mcp", "--profile", "readonly", "--caller", caller])
    }
  }

  func testEphemeralAppLocationsNeverOfferLinksOrReadyStatus() {
    for path in ["/Volumes/Clara Screen/Clara Screen.app", "/private/var/folders/test/AppTranslocation/UUID/d/Clara Screen.app"] {
      var state = OnboardingState(command: "launcher", bundled: true, bundlePath: path)
      state.update(running: (true, true), fresh: (true, true))
      state.cli = .ready
      state.mcp = .ready
      state.helperConnected = true
      XCTAssertTrue(state.needsMove)
      XCTAssertFalse(state.ready)
      XCTAssertTrue(state.snippets.isEmpty)
    }
    XCTAssertFalse(OnboardingState(command: "launcher", bundled: true, bundlePath: "/Applications/Clara Screen.app").needsMove)
  }

  func testGuidePaneAndPlacementAcrossScreens() {
    XCTAssertTrue(SetupPermission.accessibility.settingsURL.absoluteString.hasSuffix("?Privacy_Accessibility"))
    XCTAssertTrue(SetupPermission.screenRecording.settingsURL.absoluteString.hasSuffix("?Privacy_ScreenCapture"))
    let display = CGRect(x: -1440, y: 90, width: 1440, height: 880)
    let size = CGSize(width: 280, height: 160)
    for x in [-1440, -700] {
      let settings = CGRect(x: x, y: 70, width: 680, height: 970)
      let guide = CGRect(origin: GuidePlacement.origin(settings: settings, visible: display, size: size), size: size)
      XCTAssertTrue(display.contains(guide))
      XCTAssertFalse(settings.intersects(guide))
    }
    let small = CGRect(x: 0, y: 0, width: 800, height: 600)
    XCTAssertEqual(GuidePlacement.origin(settings: small, visible: small, size: size).x, 8)
  }
}
