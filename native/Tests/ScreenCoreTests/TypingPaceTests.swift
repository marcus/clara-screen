import CoreGraphics
import XCTest
@testable import ScreenCore

/// How long the keys of a typed text take by the helper's own pauses, what ends them when the lease runs out
/// under them, and how much text one act takes. The host waits for an act and has its lease last by this pace:
/// `KEY_MS` in packages/core/src/capabilities/helper-port.ts gives each character 12 ms, which is more than twice
/// the 5 ms here. A change of pace here has to be a change there. The fake platform adds up the pauses it is asked
/// for and sleeps for none, and the runner's clock here moves by them. All strings are synthetic.
final class TypingPaceTests: XCTestCase {
  var mac: FakeMac!
  var leases: LeaseTable!
  var runner: Runner<FakeMac>!
  let t0 = Date(timeIntervalSince1970: 2_000_000)

  /// A window whose one-line field the app names as its keyboard focus, and takes keys one at a time.
  override func setUp() {
    mac = FakeMac()
    mac.windows[7] = WindowInfo(id: 7, pid: 200, bundle: "com.example.target", app: "Target", frame: CGRect(x: 100, y: 100, width: 600, height: 400))
    mac.nodes["field"] = NodeInfo(role: "AXTextField", label: "Cabin note", value: "", frame: CGRect(x: 150, y: 200, width: 200, height: 24))
    leases = LeaseTable()
    runner = Runner(platform: mac, leases: leases, refs: RefTable<String>())
    runner.now = { [unowned self] in self.t0.addingTimeInterval(self.mac.elapsedPause) }
    runner.spawn = { _ in }
    mac.focused = "field"
    mac.values["field"] = ""
    mac.onPost = { [unowned self] e in
      if case .key(let k) = e, k.down, let s = k.unicode { self.mac.values["field", default: ""] += s }
    }
  }

  /// The helper's copy of the window's lease, told to last so many seconds from the start of the clock.
  private func hold(seconds: Double) throws {
    try leases.set(Lease(id: "L", agent: Agent(name: "clara", colour: "#0a0"), window: 7, expires: t0.addingTimeInterval(seconds)))
  }
  /// A text of so many characters typed into the field by keys in the background, with nothing in it to paste.
  private func send(_ count: Int) throws -> JSON {
    runner.refs.observe(7, size: mac.windows[7]!.frame.size)
    var a = ActRequest(op: .type, window: 7)
    a.lease = "L"
    a.method = .event
    a.paste = false
    a.target = .ref(runner.refs.ref(for: "field", window: 7))
    a.text = String(repeating: "x", count: count)
    return try runner.act(a)
  }
  /// The keys that went down with a character.
  private var keysDown: Int {
    mac.posted.filter { e in
      if case .key(let k) = e { return k.down && k.unicode != nil }
      return false
    }.count
  }

  /// A thousand characters more are five seconds more: 1 ms after each key goes down and 4 ms after it comes up.
  /// Whatever else an act waits for is the same for both texts, so the difference is the keys alone.
  func testEachTypedCharacterPausesFiveMilliseconds() throws {
    try hold(seconds: 600)
    _ = try send(1_000)
    let short = mac.elapsedPause
    XCTAssertEqual(mac.values["field"]?.count, 1_000)
    setUp()
    try hold(seconds: 600)
    _ = try send(2_000)
    XCTAssertEqual(mac.values["field"]?.count, 2_000)
    XCTAssertEqual(mac.elapsedPause - short, 5.0, accuracy: 0.000_001)
  }

  /// The lease is checked before each key, so a text that takes longer than the lease has left stops midway and
  /// the act ends as not leased, with part of the text in the field. A lease told to last the keys carries the
  /// same text to its end: that is what the host asks for before it sends a long text.
  func testATypeStopsAtTheKeyAfterItsLeaseRanOutAndGoesThroughUnderOneThatLasts() throws {
    // Twenty seconds, and 2 ms more so that the count does not rest on the last bit of a sum of pauses.
    try hold(seconds: 20.002)
    var typedChars: Int?
    XCTAssertThrowsError(try send(6_000)) { error in
      XCTAssertEqual((error as? ScreenError)?.code, .notLeased)
      typedChars = (error as? ScreenError)?.extra["typed_chars"] as? Int
    }
    // 4,000 characters take the twenty seconds, and one more goes in the 2 ms: fewer by what the act waited for
    // before its first key.
    XCTAssertLessThanOrEqual(keysDown, 4_001)
    XCTAssertGreaterThan(keysDown, 3_800)
    XCTAssertEqual(typedChars, keysDown)
    XCTAssertEqual(mac.values["field"]?.count, keysDown)

    // The minute a lease is told for, and 12 ms a character on top, as the host asks for 6,000 characters.
    setUp()
    try hold(seconds: 60 + 6_000 * 0.012)
    let r = try send(6_000)
    XCTAssertEqual(keysDown, 6_000)
    XCTAssertEqual(r["effect"] as? String, "changed")
  }

  /// One act takes ten thousand characters of text and no more, whether it types them or writes them. The docs say
  /// so, and it is why the keys of one act take about a minute at most. The refusal says that the limit is
  /// set_value's as it is type's, and names the way on that there is: the text in parts, each typed.
  func testAnActTakesTenThousandCharactersOfTextAndNoMore() {
    func parse(_ act: String, _ text: String) throws -> ActRequest {
      try ActRequest.parse(Request(["act": act, "window": 7, "target": ["ref": "e1"], "text": text]))
    }
    XCTAssertEqual(ActRequest.maxText, 10_000)
    let most = String(repeating: "x", count: 10_000)
    for act in ["type", "set_value"] {
      XCTAssertNoThrow(try parse(act, most))
      XCTAssertThrowsError(try parse(act, most + "x")) {
        XCTAssertEqual(($0 as? ScreenError)?.code, .badRequest, act)
        XCTAssertEqual(($0 as? ScreenError)?.detail,
                       "text is at most 10000 characters in one act, for set_value as for type; send a longer text in parts, each a type of its own", act)
      }
    }
  }
}
