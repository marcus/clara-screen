import CoreGraphics
import XCTest
@testable import ScreenCore

/// A screen that locks in the middle of an act. The lock is asked where the stop is asked: before the keys, the
/// pointer events, the pastes and the menu commands of an act, before its confirm, and by a `choose` before each
/// thing it sends. What the act has not sent by then is not sent, and the refusal says what went before it. All
/// strings are synthetic.
final class LockHoldsTests: XCTestCase {
  var mac: FakeMac!
  var leases: LeaseTable!
  var runner: Runner<FakeMac>!
  let t0 = Date(timeIntervalSince1970: 2_000_000)
  private let lockedScreen = "the screen is locked or asleep"

  override func setUp() {
    mac = FakeMac()
    mac.windows[7] = WindowInfo(id: 7, pid: 200, bundle: "com.example.target", app: "Target", frame: CGRect(x: 100, y: 100, width: 600, height: 400))
    mac.nodes["field"] = NodeInfo(role: "AXTextField", label: "Cabin note", value: "", actions: ["AXPress"], frame: CGRect(x: 150, y: 200, width: 200, height: 24))
    mac.nodes["other"] = NodeInfo(role: "AXTextField", label: "Name", value: "", actions: ["AXPress"], frame: CGRect(x: 150, y: 120, width: 200, height: 24))
    mac.nodes["save"] = NodeInfo(role: "AXButton", label: "Save", actions: ["AXPress"], frame: CGRect(x: 150, y: 300, width: 80, height: 24))
    leases = LeaseTable()
    runner = Runner(platform: mac, leases: leases, refs: RefTable<String>())
    runner.now = { [unowned self] in self.t0 }
    runner.spawn = { _ in }
    try! leases.set(Lease(id: "L", agent: Agent(name: "clara", colour: "#0a0"), window: 7, expires: t0.addingTimeInterval(60)))
  }

  private func act(_ op: ActOp, _ target: Target?, _ edit: (inout ActRequest) -> Void = { _ in }) throws -> JSON {
    var a = ActRequest(op: op, window: 7); a.lease = "L"; a.target = target; edit(&a)
    return try sentChecked(runner, mac, a)
  }
  private func set(_ e: String, _ text: String, _ method: InputMethod = .auto, confirm: Bool = false) throws -> JSON {
    try act(.setValue, ref(e)) { $0.text = text; $0.method = method; $0.confirm = confirm }
  }
  private func ref(_ e: String) -> Target {
    runner.refs.observe(7, size: mac.windows[7]!.frame.size)
    return .ref(runner.refs.ref(for: e, window: 7))
  }
  private func error(_ f: () throws -> Any) -> ScreenError? {
    do { _ = try f(); return nil } catch { return error as? ScreenError }
  }
  private func foregroundLease() throws {
    try leases.set(Lease(id: "F", agent: Agent(name: "clara", colour: "#0a0"), window: nil, expires: t0.addingTimeInterval(60)))
  }
  private var keysPosted: String {
    mac.posted.compactMap { e -> String? in if case .key(let k) = e, k.down { return k.unicode }; return nil }.joined()
  }
  /// What the fake's log holds of what an act sends or writes, and of a window brought forward.
  private var sends: [String] {
    mac.log.filter { line in ["perform ", "set ", "focus ", "activate ", "raise ", "menu ", "paste ", "replace-selection "].contains { line.hasPrefix($0) } }
  }

  /// What can come between two steps of one act, with the refusal that is its own.
  private let interruptions: [(what: String, code: ErrorCode)] = [
    ("the lock", .locked), ("a stop", .stopped), ("the person's own key", .userActive), ("the end of the lease", .notLeased),
  ]
  private func interrupt(_ what: String) {
    switch what {
    case "the lock": mac.locked = true
    case "a stop": _ = leases.stop(now: t0.addingTimeInterval(1))
    case "the person's own key": _ = leases.noteUserInput(window: 7, now: t0.addingTimeInterval(1), kind: "key")
    default: runner.now = { [unowned self] in self.t0.addingTimeInterval(61) }
    }
  }
  private let notSubmitted = ". The value was sent before that and nothing was submitted, so read the field before sending it again"

  // MARK: 1. before anything of the act went

  /// The cursor travels to its target after the act's first checks, and that takes a moment. A screen that locks in
  /// that moment gets nothing of the act, whatever it would have sent. Nothing of it had begun, so the same call
  /// can be sent again once the screen is unlocked.
  func testALockThatComesWhileTheCursorTravelsHoldsTheWholeAct() throws {
    let acts: [(what: String, front: Bool, run: () throws -> JSON)] = [
      ("a click at a point", false, { try self.act(.click, .point(CGPoint(x: 50, y: 50))) { $0.method = .event } }),
      ("a press by ref", false, { try self.act(.press, self.ref("save")) }),
      ("a focus by ref", false, { try self.act(.focus, self.ref("field")) }),
      ("keys", false, { try self.act(.keys, nil) { $0.keys = try! Keys.parseSequence("return") } }),
      ("keys in front", true, { try self.act(.keys, nil) { $0.keys = try! Keys.parseSequence("return"); $0.method = .foreground } }),
      ("a text", false, { try self.act(.type, self.ref("field")) { $0.text = "Pier 9"; $0.method = .event } }),
      ("a text in front", true, { try self.act(.type, self.ref("field")) { $0.text = "Pier 9"; $0.method = .foreground } }),
      ("a value", false, { try self.set("field", "Pier 9") }),
    ]
    for (what, front, run) in acts {
      setUp()
      if front { try foregroundLease() }
      mac.values = ["field": ""]
      mac.focused = "field"
      mac.elapse = { [unowned self] _ in if self.mac.log.last?.hasPrefix("glide ") == true { self.mac.locked = true } }
      let e = error { try run() }
      XCTAssertEqual(e?.code, .locked, what)
      XCTAssertEqual(e?.detail, lockedScreen, what)
      XCTAssertEqual(e?.extra["input_sent"] as? Bool, false, what)
      XCTAssertEqual(e?.retryable, true, "\(what): nothing of the act had begun")
      XCTAssertTrue(mac.posted.isEmpty, "\(what): \(mac.posted.count) events went")
      XCTAssertEqual(sends, [], what)
      XCTAssertEqual(mac.values["field"], "", what)
    }
  }

  // MARK: 2. the confirm

  /// A value is written, and the settle time and the looks at the field pass before it is submitted. What comes in
  /// that time holds the confirm, by its action and by the Return that stands in for it, from behind and in front.
  /// The refusal is the one of what came. It says that input of the act went and that nothing was submitted, and it
  /// is not one to send again as it stands.
  func testWhatComesBeforeTheConfirmOfAValueHoldsItAndSaysThatNothingWasSubmitted() throws {
    for (way, actions) in [("the confirm action", ["AXConfirm"]), ("a Return", ["AXPress"])] {
      for method in [InputMethod.auto, .foreground] {
        for (came, code) in interruptions {
          setUp()
          if method == .foreground { try foregroundLease() }
          let what = "\(way), \(method), \(came)"
          mac.nodes["field"]!.actions = actions
          mac.values = ["field": "Ferry ticket"]
          mac.onFocus = { [unowned self] e in self.mac.states[e] = AXState(focused: true) }
          // The value is written and the field holds it. What comes, comes in the settle time after it.
          mac.onPause = { [unowned self] in
            if self.mac.log.contains("set field Pier 9"), self.mac.paused.last == 0.2 { self.interrupt(came) }
          }
          let e = error { try self.set("field", "Pier 9", method, confirm: true) }
          XCTAssertEqual(e?.code, code, what)
          XCTAssertEqual(e?.detail.hasSuffix(notSubmitted), true, "\(what): \(e?.detail ?? "no refusal")")
          XCTAssertEqual(e?.extra["input_sent"] as? Bool, true, what)
          XCTAssertEqual(e?.retryable, false, what)
          XCTAssertFalse(mac.log.contains("perform field AXConfirm"), "\(what): the confirm action went")
          XCTAssertTrue(mac.posted.isEmpty, "\(what): a Return went")
          XCTAssertFalse(mac.log.contains { $0.hasPrefix("activate ") }, "\(what): the window was brought forward for a Return")
          XCTAssertEqual(mac.values["field"], "Pier 9", "\(what): the value stays as it was written")
        }
      }
    }
    // The sentence of a lock there, whole.
    setUp()
    mac.nodes["field"]!.actions = ["AXConfirm"]
    mac.values = ["field": "Ferry ticket"]
    mac.onPause = { [unowned self] in if self.mac.log.contains("set field Pier 9"), self.mac.paused.last == 0.2 { self.mac.locked = true } }
    XCTAssertEqual(error { try self.set("field", "Pier 9", .auto, confirm: true) }?.detail,
                   "the screen is locked or asleep. The value was sent before that and nothing was submitted, so read the field before sending it again")
  }

  /// The confirm action can take two seconds to be refused, and a Return then stands in for it. What comes while the
  /// app is asked holds that Return, and the focus write that goes before it.
  func testWhatComesWhileTheAppIsAskedToConfirmHoldsTheReturn() {
    for (came, code) in interruptions {
      setUp()
      mac.nodes["field"]!.actions = ["AXConfirm"]
      mac.values = ["field": "Ferry ticket"]
      mac.performResults["AXConfirm"] = .unsupported("no such action")
      mac.onFocus = { [unowned self] e in self.mac.states[e] = AXState(focused: true) }
      mac.onPerform = { [unowned self] _ in self.interrupt(came) }
      let e = error { try self.set("field", "Pier 9", .auto, confirm: true) }
      XCTAssertEqual(e?.code, code, came)
      XCTAssertEqual(e?.detail.hasSuffix(notSubmitted), true, "\(came): \(e?.detail ?? "no refusal")")
      XCTAssertEqual(e?.extra["input_sent"] as? Bool, true, came)
      XCTAssertEqual(e?.retryable, false, came)
      XCTAssertEqual(mac.log.filter { $0 == "focus field" }.count, 1, "\(came): the keyboard was moved to the field for a Return")
      XCTAssertTrue(mac.posted.isEmpty, "\(came): a Return went")
      XCTAssertEqual(mac.values["field"], "Pier 9", came)
    }
  }

  // MARK: 3. a paste

  /// The keyboard way of a value pastes under method auto, after looks at the app's focus that wait on an app which
  /// is slow to answer. A screen that locks in that time gets no paste, and no key in its place.
  func testALockThatComesBeforeThePasteOfAValueHoldsIt() {
    mac.ignoreSetValue = true           // the field answers ok to a value and keeps what it held
    mac.values = ["field": ""]
    mac.focused = "field"
    mac.focusUnread = true              // the app does not say at first where its focus is, and then names the field
    mac.onPaste = { [unowned self] text in self.mac.values["field"] = text; return "Edit > Paste" }
    mac.onPause = { [unowned self] in
      guard self.mac.focusUnread, self.mac.log.contains("replace-selection field Window seat") else { return }
      self.mac.focusUnread = false
      self.mac.locked = true
    }
    let e = error { try self.set("field", "Window seat") }
    XCTAssertEqual(e?.code, .locked)
    XCTAssertEqual(e?.extra["input_sent"] as? Bool, true, "a write of the value went before the lock came")
    XCTAssertEqual(e?.retryable, false)
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("paste ") }, "\(mac.log)")
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertEqual(mac.values["field"], "")
  }

  /// A `type` pastes a text that holds an @ or a character outside ASCII, once the keyboard is on its field. A screen
  /// that locks as the keyboard is moved there gets no paste either.
  func testALockThatComesBeforeThePasteOfATypedTextHoldsIt() {
    mac.values = ["field": "", "other": "Ada"]
    mac.focused = "other"
    mac.onFocus = { [unowned self] e in self.mac.focused = e; self.mac.locked = true }
    mac.onPaste = { [unowned self] text in self.mac.values["field"] = text; return "Edit > Paste" }
    let e = error { try self.act(.type, self.ref("field")) { $0.text = "ada@example.test" } }
    XCTAssertEqual(e?.code, .locked)
    XCTAssertEqual(e?.extra["input_sent"] as? Bool, false, "the keyboard was moved, and nothing was sent")
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("paste ") }, "\(mac.log)")
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertEqual(mac.values, ["field": "", "other": "Ada"])
  }

  // MARK: 4. keys

  /// Every key of a text is asked for, from behind and in front, where a key goes to whatever has the keyboard. A
  /// screen that locks while a text is typed gets no further key, and the refusal counts the ones that went.
  func testALockThatComesWhileATextIsTypedHoldsTheNextKey() throws {
    for method in [InputMethod.event, .foreground] {
      setUp()
      if method == .foreground { try foregroundLease() }
      mac.values = ["field": ""]
      mac.focused = "field"
      var downs = 0
      mac.onPost = { [unowned self] e in
        guard case .key(let k) = e, k.down, let s = k.unicode else { return }
        downs += 1
        self.mac.values["field", default: ""] += s
        if downs == 3 { self.mac.locked = true }
      }
      let e = error { try self.act(.type, self.ref("field")) { $0.text = "Window seat"; $0.method = method } }
      XCTAssertEqual(e?.code, .locked, "\(method)")
      XCTAssertEqual(e?.detail, lockedScreen, "\(method)")
      XCTAssertEqual(e?.extra["typed_chars"] as? Int, 3, "\(method)")
      XCTAssertEqual(e?.extra["input_sent"] as? Bool, true, "\(method)")
      XCTAssertEqual(e?.retryable, false, "\(method)")
      XCTAssertEqual(keysPosted, "Win", "\(method)")
      XCTAssertEqual(mac.values["field"], "Win", "\(method)")
    }
  }

  /// The keyboard way of a value selects what the field holds and types over it. A screen that locks once the
  /// Select All is pressed gets none of the keys, and the refusal names the Select All as what went.
  func testALockThatComesBeforeTheFirstKeyOfAValueHoldsIt() {
    mac.menu = [(MenuShortcut(char: "A"), "Edit > Select All")]
    mac.values = ["field": "Ferry ticket"]
    mac.focused = "field"
    mac.onMenuPress = { [unowned self] _ in self.mac.locked = true }
    let e = error { try self.set("field", "Window seat", .event) }
    XCTAssertEqual(e?.code, .locked)
    XCTAssertEqual(e?.extra["combos_sent"] as? Int, 1, "the Select All")
    XCTAssertNil(e?.extra["typed_chars"])
    XCTAssertEqual(e?.extra["input_sent"] as? Bool, true)
    XCTAssertEqual(e?.retryable, false)
    XCTAssertEqual(keysPosted, "")
    XCTAssertEqual(mac.values["field"], "Ferry ticket")
  }

  // MARK: 5. a click for the keyboard, and a choose

  /// Under method event the keyboard way reaches into a window that is not the app's key window with a click in the
  /// field. A screen that locks before that click gets no pointer event.
  func testALockThatComesBeforeTheClickForTheKeyboardHoldsIt() {
    mac.values = ["field": "", "other": "Ada"]
    mac.focused = "other"
    mac.keyWindow = 8                   // another window of the app has its keyboard
    mac.candidates = [("field", mac.nodes["field"]!, false, true, 7)]
    mac.onFocus = { [unowned self] _ in self.mac.locked = true }   // as the focus write that goes with the click is sent
    let e = error { try self.set("field", "Window seat", .event) }
    XCTAssertEqual(e?.code, .locked)
    XCTAssertEqual(e?.extra["input_sent"] as? Bool, false)
    XCTAssertTrue(mac.posted.isEmpty, "\(mac.posted.count) pointer events went")
    XCTAssertEqual(mac.values, ["field": "", "other": "Ada"])
  }

  /// A choose asks before each thing it sends, behind the same check. A screen that locks as it begins to read the
  /// control gets no press of an option.
  func testALockThatComesAsAChooseBeginsHoldsItsPress() {
    mac.nodes["pop"] = NodeInfo(role: "AXPopUpButton", label: "Deck", value: "Main deck", actions: ["AXPress"], frame: CGRect(x: 150, y: 340, width: 120, height: 24))
    mac.values["pop"] = "Main deck"
    mac.nodes["pop.m"] = NodeInfo(role: "AXMenu", actions: ["AXCancel"]); mac.parents["pop.m"] = "pop"
    for (i, name) in ["Main deck", "Upper deck"].enumerated() {
      mac.nodes["pop.m.\(i)"] = NodeInfo(role: "AXMenuItem", label: name, actions: ["AXPress"]); mac.parents["pop.m.\(i)"] = "pop.m"
    }
    mac.onPress = { [unowned self] e in if e == "pop.m.1" { self.mac.values["pop"] = "Upper deck" } }
    // The first time the open menu is asked for is the choose noting what was open before it, after the act's own checks.
    mac.onMenuAsked = { [unowned self] in self.mac.locked = true }
    let e = error { try self.act(.action, self.ref("pop")) { $0.action = "choose"; $0.text = "upper" } }
    XCTAssertEqual(e?.code, .locked)
    XCTAssertEqual(e?.extra["input_sent"] as? Bool, false)
    XCTAssertEqual(e?.retryable, true)
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("perform ") }, "\(mac.log)")
    XCTAssertEqual(mac.values["pop"], "Main deck")
  }
}
