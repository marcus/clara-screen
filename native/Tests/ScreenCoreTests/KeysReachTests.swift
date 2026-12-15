import CoreGraphics
import XCTest
@testable import ScreenCore

/// Whether keys sent to a window from behind would reach it, asked with nothing sent (Runner.keysReach): what a
/// caller that clicks first and types after asks before its click. The answer is held to what the keys themselves
/// are told. All strings are synthetic.
final class KeysReachTests: XCTestCase {
  var mac: FakeMac!
  var leases: LeaseTable!
  var runner: Runner<FakeMac>!
  let t0 = Date(timeIntervalSince1970: 2_000_000)
  /// A second window of the same app: a list of sailings beside the timetable.
  let other = WindowInfo(id: 8, pid: 200, bundle: "com.example.target", app: "Target", title: "Sailings", frame: CGRect(x: 300, y: 200, width: 400, height: 300))

  override func setUp() {
    mac = FakeMac()
    // The fake keeps this by thread, so what an earlier test sent is not taken for this one's.
    mac.inputSeen = false
    mac.windows[7] = WindowInfo(id: 7, pid: 200, bundle: "com.example.target", app: "Target", title: "Timetable", frame: CGRect(x: 100, y: 100, width: 600, height: 400))
    mac.windows[8] = other
    mac.nodes["field"] = NodeInfo(role: "AXTextField", label: "Cabin note", value: "", frame: CGRect(x: 150, y: 200, width: 200, height: 24))
    leases = LeaseTable()
    runner = Runner(platform: mac, leases: leases, refs: RefTable<String>())
    runner.now = { [unowned self] in self.t0 }
    runner.spawn = { _ in }
    try! leases.set(Lease(id: "L", agent: Agent(name: "clara", colour: "#0a0"), window: 7, expires: t0.addingTimeInterval(60)))
  }

  private func refusal(_ f: () throws -> Any) -> ScreenError? {
    do { _ = try f(); return nil } catch { return error as? ScreenError }
  }
  /// What text typed at a point from behind is told: the act a fill at a point sends after its click.
  private func typedBehind() -> ScreenError? {
    var a = ActRequest(op: .type, window: 7); a.lease = "L"; a.target = .point(CGPoint(x: 80, y: 110)); a.text = "Deck 4"; a.method = .event
    return refusal { try sentChecked(self.runner, self.mac, a) }
  }
  /// Nothing reached the app: no event, no write, no focus moved.
  private func nothingWent(_ what: String, file: StaticString = #filePath, line: UInt = #line) {
    XCTAssertTrue(mac.posted.isEmpty, "\(what): no event", file: file, line: line)
    XCTAssertFalse(mac.inputSeen, "\(what): no input", file: file, line: line)
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("focus") || $0.hasPrefix("activate") || $0.hasPrefix("set") }, "\(what): nothing moved or written, log \(mac.log)", file: file, line: line)
  }

  func testAWindowThatHasItsAppsKeyboardIsAnsweredYesAndNothingIsSent() throws {
    let reply = try runner.keysReach(window: 7)
    XCTAssertEqual(reply["keys_reach"] as? Bool, true)
    XCTAssertEqual(reply.count, 1, "the answer is the one word")
    nothingWent("a window that has the keyboard")
    XCTAssertNil(typedBehind(), "and the keys that are asked about go")
  }

  func testAnotherWindowOfTheAppHasTheKeyboardAndTheAnswerIsWhatTheKeysAreTold() throws {
    mac.keyWindow = 8
    let asked = refusal { try self.runner.keysReach(window: 7) }
    nothingWent("another window has the keyboard")
    let typed = typedBehind()
    XCTAssertEqual(asked?.code, .needsForeground)
    XCTAssertEqual(asked?.code, typed?.code)
    XCTAssertEqual(asked?.detail, typed?.detail, "the sentence is the one the keys get")
    XCTAssertEqual(asked?.detail, "Target's key window is another window, so keys would go there; retry with method foreground")
    XCTAssertNotEqual(asked?.retryable, false, "nothing was sent, and the answer does not say otherwise")
    XCTAssertEqual(asked?.extra["reason"] as? String, "key_window", "a word to go by where the check names none")
    XCTAssertNil(asked?.extra["focus_click"])
    XCTAssertTrue(mac.posted.isEmpty, "the keys that were refused sent nothing either")
  }

  func testTheWindowThatHasTheKeyboardIsNamedWhereItStandsInFront() throws {
    mac.keyWindow = 8
    mac.blockerList = [Blocker(window: other, modal: false)]
    let asked = refusal { try self.runner.keysReach(window: 7) }
    nothingWent("the window with the keyboard stands in front")
    XCTAssertEqual(asked?.code, .needsForeground)
    XCTAssertEqual(asked?.detail, "window 8 \"Sailings\" (Target) has the keyboard, not window 7, so keys would go there; retry with method foreground, or act in window 8")
    XCTAssertEqual(asked?.detail, typedBehind()?.detail)
    XCTAssertEqual((asked?.extra["blocked_by"] as? JSON)?["window"] as? Int, 8)
    XCTAssertEqual(asked?.extra["reason"] as? String, "key_window")
    XCTAssertNotEqual(asked?.retryable, false)
  }

  func testADialogOfTheAppKeepsItsOwnReasonAndIsNotOneToAskAgainInFront() throws {
    mac.keyWindow = 8
    mac.blockerList = [Blocker(window: other, modal: true)]
    let asked = refusal { try self.runner.keysReach(window: 7) }
    nothingWent("a dialog has the keyboard")
    let typed = typedBehind()
    XCTAssertEqual(asked?.code, .needsForeground)
    XCTAssertEqual(asked?.detail, "window 8 \"Sailings\" (Target) is a dialog and has the keyboard, so keys would not reach window 7 in front either; act in window 8 instead")
    XCTAssertEqual(asked?.detail, typed?.detail)
    XCTAssertEqual(asked?.extra["reason"] as? String, "blocked", "the dialog's reason stands")
    XCTAssertEqual(asked?.retryable, false, "the keys would not go in front either")
    XCTAssertEqual((asked?.extra["blocked_by"] as? JSON)?["window"] as? Int, 8)
  }

  func testAnAppThatDoesNotSayWhichWindowHasItsKeyboardIsAnsweredAsItsKeysAre() throws {
    mac.keyWindow = nil
    let asked = refusal { try self.runner.keysReach(window: 7) }
    nothingWent("an app that names no key window")
    XCTAssertEqual(asked?.code, .needsForeground)
    XCTAssertEqual(asked?.detail, "Target does not say which window has keyboard focus, so keys could go elsewhere; retry with method foreground")
    XCTAssertEqual(asked?.detail, typedBehind()?.detail)
    XCTAssertEqual(asked?.extra["reason"] as? String, "key_window")
  }

  func testAWindowThatCannotBeAskedAboutIsRefusedAsAnActOnItIs() throws {
    mac.locked = true
    XCTAssertEqual(refusal { try self.runner.keysReach(window: 7) }?.code, .locked)
    mac.locked = false
    XCTAssertEqual(refusal { try self.runner.keysReach(window: 99) }?.code, .noWindow)
    mac.windows[7] = WindowInfo(id: 7, pid: 200, bundle: "com.example.target", app: "Target", frame: CGRect(x: 100, y: 100, width: 600, height: 400), minimized: true)
    XCTAssertEqual(refusal { try self.runner.keysReach(window: 7) }?.code, .minimized)
    mac.windows[7] = WindowInfo(id: 7, pid: 200, bundle: "com.1password.1password", app: "Vault", frame: CGRect(x: 100, y: 100, width: 600, height: 400))
    XCTAssertEqual(refusal { try self.runner.keysReach(window: 7) }?.code, .hiddenApp)
    mac.windows[7] = WindowInfo(id: 7, pid: 200, bundle: "com.example.target", app: "Target", frame: CGRect(x: 100, y: 100, width: 600, height: 400), systemChrome: true)
    XCTAssertEqual(refusal { try self.runner.keysReach(window: 7) }?.code, .noWindow, "system chrome is not asked about unasked")
    XCTAssertEqual(try runner.keysReach(window: 7, systemChrome: true)["keys_reach"] as? Bool, true)
    nothingWent("a window that cannot be asked about")
  }

  /// The helper answers the question under the name the host asks it by, and says in its hello that it does: a
  /// host asks only a helper that says so. Held on the source, since the app target has no tests of its own.
  func testTheHelperAnswersTheQuestionAndSaysSoInItsHello() throws {
    let file = URL(fileURLWithPath: "\(#filePath)").deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
      .appendingPathComponent("Sources/clara-screen/App.swift")
    let source = try String(contentsOf: file, encoding: .utf8)
    let lines = source.components(separatedBy: "\n").map { $0.trimmingCharacters(in: .whitespaces) }
    XCTAssertEqual(lines.filter { $0 == "case \"keys_reach\":" }.count, 1, "one case answers it")
    XCTAssertEqual(lines.filter { $0.hasPrefix("return try runner.keysReach(window:") }.count, 1, "and it asks the runner")
    XCTAssertEqual(lines.filter { $0 == "\"keys_reach\": true," }.count, 1, "the hello says that the question is answered")
  }
}
