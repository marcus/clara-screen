import XCTest
import ScreenCore

final class PreferencesTests: XCTestCase {
  func testOverlayDefaultsAndExistingChoices() throws {
    let suite = "PreferencesTests.\(UUID().uuidString)"
    let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
    defer { defaults.removePersistentDomain(forName: suite) }
    PreferencesState.register(in: defaults)
    XCTAssertTrue(defaults.bool(forKey: "ClaraScreen.cursorVisible"))
    XCTAssertEqual(defaults.double(forKey: "ClaraScreen.cursorLingerSeconds"), 15)
    XCTAssertTrue(defaults.bool(forKey: "ClaraScreen.windowOutlinesVisible"))
    XCTAssertEqual(PreferencesState.lingerOptions, [1.5, 5, 15, 30, 60])

    defaults.set(false, forKey: "ClaraScreen.cursorVisible")
    defaults.set(1.5, forKey: "ClaraScreen.cursorLingerSeconds")
    defaults.set(false, forKey: "ClaraScreen.windowOutlinesVisible")
    PreferencesState.register(in: defaults)
    XCTAssertFalse(defaults.bool(forKey: PreferencesState.cursorVisible))
    XCTAssertEqual(defaults.double(forKey: PreferencesState.cursorLingerSeconds), 1.5)
    XCTAssertFalse(defaults.bool(forKey: PreferencesState.windowOutlinesVisible))
  }

  func testChangingLingerRecalculatesFromTheLastActionWithoutRevivingAHiddenCursor() {
    var cursor = CursorActivity()
    cursor.begin()
    cursor.park(at: 10)
    XCTAssertEqual(cursor.advance(at: 12, linger: PreferencesState.defaultLinger), 13)
    XCTAssertEqual(cursor.phase, .idle)
    XCTAssertEqual(cursor.advance(at: 13, linger: 30), 27)
    XCTAssertNil(cursor.advance(at: 13, linger: 1.5))
    XCTAssertEqual(cursor.phase, .hidden)
    XCTAssertNil(cursor.advance(at: 14, linger: 30))
    XCTAssertEqual(cursor.phase, .hidden)
  }

  private func config(_ path: String = "/Applications/Clara Screen.app",
                      feed: String? = "https://example.org/appcast.xml", key: String? = "public-key") -> SparkleConfig {
    SparkleConfig.evaluate(bundlePath: path, feedURL: feed, publicKey: key)
  }

  private let disabled = SparkleConfig.unconfigured(reason: "Automatic updates require a signed release build with a feed URL.")

  func testConfiguredApp() {
    XCTAssertEqual(config(), .configured)
    XCTAssertEqual(config("/Applications/Test.app/", feed: "HTTPS://example.org:8443/mac/feed?arch=arm64"), .configured)
  }

  func testBareExecutablesAndTestBundlesStayDisabled() {
    for path in ["", "/tmp/clara-screen", "Test.xctest", "/tmp/Test.app/Contents/MacOS/tool", "Test.app.backup"] {
      XCTAssertEqual(config(path), disabled, path)
    }
  }

  func testBothKeysRequired() {
    for value: String? in [nil, "", " \t\n"] {
      XCTAssertEqual(config(feed: value), disabled)
      XCTAssertEqual(config(key: value), disabled)
      XCTAssertEqual(config(feed: value, key: value), disabled)
    }
  }

  func testInvalidOrInsecureFeedStaysDisabled() {
    for feed in ["http://example.org", "file:///appcast.xml", "//example.org", "https:", "https:///appcast.xml",
                 "https://", "https://foo bar", "https://example.org/bad url", "https://example.org:70000",
                 "https://user@example.org", "https://example.org:abc", "https://example.org/%xx"] {
      XCTAssertEqual(config(feed: feed), disabled, feed)
    }
  }
}
