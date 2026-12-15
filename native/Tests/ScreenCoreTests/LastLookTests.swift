import CoreGraphics
import XCTest
@testable import ScreenCore

/// Two things the clipboard's Copy rests on, to tell its own Copy from a copy the person makes in the same moment.
/// What the caller of a `keys` act asks last, right before a combination goes out (ActRequest.beforeSend): an act
/// can take seconds to get to its press. And the tap's word for a copy or cut key of the person's own
/// (TapClassifier.copiesOrCuts). All strings are synthetic.
final class LastLookTests: XCTestCase {
  var mac: FakeMac!
  var leases: LeaseTable!
  var runner: Runner<FakeMac>!
  let t0 = Date(timeIntervalSince1970: 2_000_000)

  override func setUp() {
    mac = FakeMac()
    mac.windows[7] = WindowInfo(id: 7, pid: 200, bundle: "com.example.target", app: "Target", frame: CGRect(x: 100, y: 100, width: 600, height: 400))
    leases = LeaseTable()
    runner = Runner(platform: mac, leases: leases, refs: RefTable<String>())
    runner.now = { [unowned self] in self.t0 }
    runner.spawn = { _ in }
    try! leases.set(Lease(id: "L", agent: Agent(name: "clara", colour: "#0a0"), window: 7, expires: t0.addingTimeInterval(60)))
  }

  private let held = ScreenError(.failed, "held by the caller")

  private func keys(_ s: String, _ look: (() throws -> Void)? = nil) throws -> JSON {
    var a = ActRequest(op: .keys, window: 7); a.lease = "L"; a.keys = try! Keys.parseSequence(s); a.beforeSend = look
    return try sentChecked(runner, mac, a)
  }
  private func error(_ f: () throws -> Any) -> ScreenError? {
    do { _ = try f(); return nil } catch { return error as? ScreenError }
  }
  private var menuItemsPressed: [String] { mac.log.filter { $0.hasPrefix("menu ") } }

  // MARK: the caller's last look

  /// A Copy sent to an app that is not in front is pressed as the menu item that has it. The bar is read for the
  /// lookup and searched again for the press, and the caller is asked after both, with the item found.
  func testTheLookComesOnceTheItemIsFoundAndRightBeforeItIsPressed() throws {
    mac.menu = [(MenuShortcut(char: "C"), "Edit > Copy")]
    var order: [String] = []
    mac.onMenuLookup = { order.append("lookup") }
    mac.onMenuSearch = { order.append("search") }
    mac.onMenuPress = { _ in order.append("press") }
    let reply = try keys("cmd+c") { order.append("look") }
    XCTAssertEqual(order, ["lookup", "search", "look", "press"])
    XCTAssertEqual(reply["menu_item"] as? String, "Edit > Copy")
  }

  /// What the look throws is the act's refusal. The item is not pressed and no key goes in its place.
  func testALookThatThrowsPressesNothingAndSendsNoKey() {
    mac.menu = [(MenuShortcut(char: "C"), "Edit > Copy")]
    let e = error { try self.keys("cmd+c") { throw self.held } }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.detail, "held by the caller")
    XCTAssertEqual(e?.extra["input_sent"] as? Bool, false)
    XCTAssertNil(e?.extra["combos_sent"])
    XCTAssertEqual(mac.menuPresses, 1, "the press had begun, and was held with its item found")
    XCTAssertEqual(menuItemsPressed, [])
    XCTAssertTrue(mac.posted.isEmpty, "keys went in the item's place")
  }

  /// The act's own questions come first: a stop that comes while the bar is searched is the refusal, and the
  /// caller is not asked at all.
  func testAStopIsAskedBeforeTheCallersLook() {
    mac.menu = [(MenuShortcut(char: "C"), "Edit > Copy")]
    mac.onMenuSearch = { [unowned self] in _ = self.leases.stop(now: self.t0.addingTimeInterval(1)) }
    var looks = 0
    let e = error { try self.keys("cmd+c") { looks += 1 } }
    XCTAssertEqual(e?.code, .stopped)
    XCTAssertEqual(looks, 0)
    XCTAssertEqual(menuItemsPressed, [])
  }

  /// A combination that no menu lists goes as key events, and the look comes before the first of them.
  func testTheLookComesBeforeKeysThatGoAsEvents() throws {
    var postedAtLook = -1
    _ = try keys("cmd+c") { postedAtLook = self.mac.posted.count }
    XCTAssertEqual(postedAtLook, 0)
    XCTAssertFalse(mac.posted.isEmpty, "the keys went")
    XCTAssertEqual(menuItemsPressed, [])

    setUp()
    let e = error { try self.keys("cmd+c") { throw self.held } }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.extra["input_sent"] as? Bool, false)
    XCTAssertTrue(mac.posted.isEmpty)
  }

  /// It is asked before each combination of the act. One that is held after another went says that one went.
  func testTheLookIsAskedBeforeEachCombination() throws {
    mac.menu = [(MenuShortcut(char: "C"), "Edit > Copy"), (MenuShortcut(char: "S"), "File > Save")]
    var looks = 0
    _ = try keys("cmd+c cmd+s") { looks += 1 }
    XCTAssertEqual(looks, 2)
    XCTAssertEqual(menuItemsPressed, ["menu Edit > Copy", "menu File > Save"])

    setUp()
    mac.menu = [(MenuShortcut(char: "C"), "Edit > Copy"), (MenuShortcut(char: "S"), "File > Save")]
    looks = 0
    let e = error { try self.keys("cmd+c cmd+s") { looks += 1; if looks == 2 { throw self.held } } }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.extra["combos_sent"] as? Int, 1)
    XCTAssertEqual(e?.extra["input_sent"] as? Bool, true)
    XCTAssertEqual(menuItemsPressed, ["menu Edit > Copy"])
  }

  /// No request sets the look: it is not a field of the wire.
  func testARequestCannotSetTheLook() throws {
    let a = try ActRequest.parse(Request(["act": "keys", "window": 7, "keys": ["cmd+c"], "beforeSend": true, "before_send": "x"]))
    XCTAssertNil(a.beforeSend)
    XCTAssertEqual(a.keys.count, 1)
  }

  // MARK: the person's own Copy or Cut, by its key

  /// Command with the character c or x, in either case, whatever else is held.
  func testACopyOrCutKeyIsCommandWithTheCharacterCOrX() {
    let command = CGEventFlags.maskCommand
    for c in ["c", "C", "x", "X"] {
      XCTAssertTrue(TapClassifier.copiesOrCuts(.keyDown, flags: command, character: { c }), c)
      XCTAssertTrue(TapClassifier.copiesOrCuts(.keyDown, flags: [command, .maskShift], character: { c }), c)
      XCTAssertTrue(TapClassifier.copiesOrCuts(.keyDown, flags: [command, .maskAlternate, .maskControl], character: { c }), c)
    }
    for c in ["v", "a", "z", "", "cc", "\u{0441}", "\u{00E7}"] {
      XCTAssertFalse(TapClassifier.copiesOrCuts(.keyDown, flags: command, character: { c }), "\"\(c)\"")
    }
    XCTAssertFalse(TapClassifier.copiesOrCuts(.keyDown, flags: command, character: { nil }), "an event that carries no character")
    // Only a key that goes down: not a click or a scroll with Command held.
    let others: [CGEventType] = [.leftMouseDown, .scrollWheel, .keyUp, .flagsChanged]
    for t in others {
      XCTAssertFalse(TapClassifier.copiesOrCuts(t, flags: command, character: { "c" }), "\(t.rawValue)")
    }
  }

  /// The character of a key is asked for only where Command is down: what a person types is never looked at.
  func testTheCharacterOfAKeyWithoutCommandIsNeverAskedFor() {
    var asked = 0
    let character: () -> String? = { asked += 1; return "c" }
    let withoutCommand: [CGEventFlags] = [CGEventFlags(), .maskShift, .maskControl, .maskAlternate, [.maskControl, .maskAlternate, .maskShift]]
    for flags in withoutCommand {
      XCTAssertFalse(TapClassifier.copiesOrCuts(.keyDown, flags: flags, character: character), "\(flags.rawValue)")
    }
    XCTAssertFalse(TapClassifier.copiesOrCuts(.leftMouseDown, flags: .maskCommand, character: character))
    XCTAssertEqual(asked, 0)
    XCTAssertTrue(TapClassifier.copiesOrCuts(.keyDown, flags: .maskCommand, character: character))
    XCTAssertEqual(asked, 1)
  }
}
