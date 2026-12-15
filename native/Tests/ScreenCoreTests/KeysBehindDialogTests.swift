import CoreGraphics
import XCTest
@testable import ScreenCore

/// Keys for a window behind a dialog of its app, where the app does not say which window has its keyboard.
///
/// Such an app is taken at its pid once it is in front, and behind it is judged by what else it says of its focus:
/// its focused element, its main window. Neither tells that a modal window of the app stands in front of the
/// target, and that window has the keys. So keys, typed text and a paste are refused as they are for a dialog the
/// app names as its key window (`blocked`, not retryable, the dialog in `blocked_by`): behind, in front before the
/// window is raised and once it is, and at the looks between keys. An app that names its focused window has the
/// windows in front of its target read no more often than before, and neither has a pointer.
final class KeysBehindDialogTests: XCTestCase {
  var mac: FakeMac!
  var leases: LeaseTable!
  var runner: Runner<FakeMac>!
  let t0 = Date(timeIntervalSince1970: 2_000_000)
  let dialog = WindowInfo(id: 9, pid: 200, bundle: "com.example.target", app: "Target", title: "Save changes?", frame: CGRect(x: 200, y: 200, width: 300, height: 120))
  /// What the app says of its focus when it names its main window and nothing else.
  let mainOnly = KeyFocus(element: .none, focused: .none, main: .id(7), onScreen: [7])
  let stands = "window 9 \"Save changes?\" (Target) is a dialog in front of window 7, so keys would not reach window 7"
  var behind: String { "\(stands) in front either; act in window 9 instead" }
  var inFront: String { "\(stands); act in window 9 instead" }
  let left = "keyboard focus left window 7 during input, so the remaining keys were not sent"

  override func setUp() {
    mac = FakeMac()
    mac.windows[7] = WindowInfo(id: 7, pid: 200, bundle: "com.example.target", app: "Target", title: "Timetable", frame: CGRect(x: 100, y: 100, width: 600, height: 400))
    mac.nodes["field"] = NodeInfo(role: "AXTextField", label: "Cabin note", value: "", frame: CGRect(x: 150, y: 200, width: 200, height: 24))
    mac.values["field"] = ""
    leases = LeaseTable()
    runner = Runner(platform: mac, leases: leases, refs: RefTable<String>())
    runner.now = { [unowned self] in self.t0 }
    runner.spawn = { _ in }
    let clara = Agent(name: "clara", colour: "#0a0")
    try! leases.set(Lease(id: "L", agent: clara, window: 7, expires: t0.addingTimeInterval(600)))
    // The same agent's foreground lease, for the acts sent with method foreground.
    try! leases.set(Lease(id: "F", agent: clara, window: nil, expires: t0.addingTimeInterval(600)))
  }

  private func act(_ op: ActOp, _ target: Target?, _ edit: (inout ActRequest) -> Void = { _ in }) throws -> JSON {
    var a = ActRequest(op: op, window: 7); a.lease = "L"; a.target = target; edit(&a)
    return try sentChecked(runner, mac, a)
  }
  private func ref(_ e: String) -> Target {
    runner.refs.observe(7, size: mac.windows[7]!.frame.size)
    return .ref(runner.refs.ref(for: e, window: 7))
  }
  private func refusal(_ f: () throws -> Any) -> ScreenError? {
    do { _ = try f(); return nil } catch { return error as? ScreenError }
  }
  private func keys(_ names: String) -> [Keys.Combo] { try! Keys.parseSequence(names) }
  private var keysDown: Int { mac.posted.filter { if case .key(let k) = $0 { return k.down }; return false }.count }
  /// How often the windows in front of the target were read.
  private var frontReads: Int { mac.log.filter { $0 == "blockers?" }.count }
  private func logged(_ prefixes: String...) -> Bool { mac.log.contains { l in prefixes.contains { l.hasPrefix($0) } } }
  private func blockedBy(_ e: ScreenError?) -> Int? { (e?.extra["blocked_by"] as? JSON)?["window"] as? Int }
  private func sent(_ e: ScreenError?) -> Bool? { e?.extra["input_sent"] as? Bool }

  /// The dialog comes up in front of window 7.
  private func putDialogUp() {
    mac.windows[9] = dialog
    mac.frontToBack = [9, 7]
    mac.blockerList = [Blocker(window: dialog, modal: true)]
  }
  /// A fresh Mac whose app does not say which window has its keyboard. `says` is what else it says of its focus;
  /// nil is an app that answers nothing. The dialog is up unless `dialog` says otherwise.
  private func unnamed(appInFront: Bool = false, says: KeyFocus? = nil, dialog up: Bool = true) {
    setUp()
    mac.keyWindow = nil; mac.raiseTakesKey = false
    mac.keyFocusReply = says
    mac.front = appInFront ? 200 : 100
    mac.frontToBack = [7]
    if up { putDialogUp() }
  }
  /// The dialog comes up as the `n`th key goes down.
  private func dialogComesUp(atKey n: Int, _ also: @escaping () -> Void = {}) {
    var downs = 0
    mac.onPost = { [unowned self] e in
      guard case .key(let k) = e, k.down else { return }
      downs += 1
      if downs == n { self.putDialogUp(); also() }
    }
  }

  /// The acts that send keys or stage a paste, by name.
  private func keyActs(_ method: InputMethod) -> [(name: String, run: () throws -> Any)] {
    [
      ("keys", { try self.act(.keys, nil) { $0.keys = self.keys("return"); $0.method = method } }),
      ("text with no target", { try self.act(.type, nil) { $0.text = "hi"; $0.method = method } }),
      ("a paste", {
        // An address goes by Edit > Paste where a field has the keyboard: the paste would be pressed.
        self.mac.focused = "field"; self.mac.onPaste = { _ in "Edit > Paste" }
        return try self.act(.type, nil) { $0.text = "crew@example.test"; $0.method = method }
      }),
      ("text at a field", { try self.act(.type, self.ref("field")) { $0.text = "hi"; $0.method = method } }),
    ]
  }

  /// The refusal a dialog gets: its code by where the act was sent, its reason, its flag and the dialog, and
  /// nothing posted, pasted, pressed or raised for it.
  private func assertBlocked(_ e: ScreenError?, inFront front: Bool, _ name: String, file: StaticString = #filePath, line: UInt = #line) {
    let code: ErrorCode = front ? .failed : .needsForeground
    XCTAssertEqual(e?.code, code, name, file: file, line: line)
    XCTAssertEqual(e?.extra["reason"] as? String, "blocked", name, file: file, line: line)
    XCTAssertEqual(e?.retryable, false, name, file: file, line: line)
    XCTAssertEqual(blockedBy(e), 9, name, file: file, line: line)
    XCTAssertTrue(mac.posted.isEmpty, "\(name): no key and no click went out", file: file, line: line)
    XCTAssertFalse(logged("activate", "raise", "paste ", "menu "), "\(name): \(mac.log)", file: file, line: line)
  }

  // MARK: in front

  func testInFrontKeysTextAndAPasteAreRefusedBeforeTheWindowIsRaised() {
    for appInFront in [false, true] {
      for c in keyActs(.foreground) {
        unnamed(appInFront: appInFront)
        let e = refusal(c.run)
        let name = "\(c.name), the app in front: \(appInFront)"
        assertBlocked(e, inFront: true, name)
        XCTAssertEqual(e?.detail, inFront, name)
        XCTAssertEqual(sent(e), false, name)
        XCTAssertFalse(logged("focus ", "set "), "\(name): \(mac.log)")
      }
    }
    // A value goes to its field by accessibility, which is not keys and is not asked this. A field that does not
    // take it gets the keys, and those are held: the refusal names the write that went.
    unnamed()
    mac.ignoreSetValue = true
    let value = refusal { try self.act(.setValue, self.ref("field")) { $0.text = "hi"; $0.method = .foreground } }
    assertBlocked(value, inFront: true, "a value's keys")
    XCTAssertEqual(value?.detail, "textField \"Cabin note\" did not take the accessibility write, and it could not be typed instead: \(inFront)")
    XCTAssertEqual(sent(value), true, "the write was answered")
    // One that takes it holds the value, and nothing is asked.
    unnamed()
    XCTAssertNil(refusal { try self.act(.setValue, self.ref("field")) { $0.text = "hi"; $0.method = .foreground } })
    XCTAssertEqual(mac.values["field"], "hi")
    XCTAssertFalse(logged("activate", "raise"), "\(mac.log)")
    // The Return of a confirm, for a field whose confirm action does not work: the value is written, and its Return
    // is held before the window is raised for it.
    unnamed()
    mac.nodes["field"]!.actions = ["AXConfirm"]; mac.performResults["AXConfirm"] = .unsupported("refused")
    let submit = refusal { try self.act(.setValue, self.ref("field")) { $0.text = "5"; $0.confirm = true; $0.method = .foreground } }
    assertBlocked(submit, inFront: true, "the Return of a confirm")
    XCTAssertEqual(submit?.detail, inFront)
    XCTAssertEqual(sent(submit), true, "the value was written")
    XCTAssertEqual(mac.values["field"], "5")
  }

  /// An app can put a dialog up as it becomes active (a document that changed on disk). Nothing read after the
  /// raise would tell where its keys go, so the windows in front are read once more before any key.
  func testInFrontADialogThatComesUpWithTheRaiseHoldsTheKeys() {
    unnamed(dialog: false)
    mac.onPause = { [unowned self] in if self.mac.log.contains("raise 7"), self.mac.windows[9] == nil { self.putDialogUp() } }
    let e = refusal { try self.act(.keys, nil) { $0.keys = self.keys("return"); $0.method = .foreground } }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.extra["reason"] as? String, "blocked")
    XCTAssertEqual(e?.retryable, false)
    XCTAssertEqual(blockedBy(e), 9)
    XCTAssertEqual(e?.detail, inFront)
    XCTAssertEqual(sent(e), false)
    XCTAssertTrue(mac.posted.isEmpty, "the Return did not go to the dialog")
    XCTAssertTrue(mac.log.contains("activate 200") && mac.log.contains("raise 7"), "the window was raised before the dialog was there: \(mac.log)")
  }

  /// What an app said of its key window before the raise says nothing of where its keys go after it. One that
  /// named a window then, the target or a second document, and names none once it is in front, with its dialog up
  /// by then, is asked like one that never named any: the windows in front are read after the raise, and no key,
  /// text or paste goes.
  func testInFrontAnAppThatNamedAKeyWindowBeforeTheRaiseAndNoneAfterItIsAskedForADialog() {
    let second = WindowInfo(id: 8, pid: 200, bundle: "com.example.target", app: "Target", title: "Crossings", frame: CGRect(x: 760, y: 100, width: 400, height: 300))
    for named in [UInt32(7), 8] {
      for c in keyActs(.foreground) {
        setUp()
        mac.keyWindow = named; mac.raiseTakesKey = false
        mac.front = 100
        mac.frontToBack = [7]
        if named == 8 {
          mac.windows[8] = second; mac.frontToBack = [8, 7]
          mac.blockerList = [Blocker(window: second, modal: false)]
        }
        // The dialog comes up as the app becomes active, and from then on the app names no focused window.
        mac.onPause = { [unowned self] in
          if self.mac.log.contains("raise 7"), self.mac.windows[9] == nil { self.putDialogUp(); self.mac.keyWindow = nil }
        }
        let e = refusal(c.run)
        let name = "\(c.name), window \(named) named before the raise"
        XCTAssertEqual(e?.code, .failed, name)
        XCTAssertEqual(e?.extra["reason"] as? String, "blocked", name)
        XCTAssertEqual(e?.retryable, false, name)
        XCTAssertEqual(blockedBy(e), 9, name)
        XCTAssertEqual(e?.detail, inFront, name)
        XCTAssertEqual(sent(e), false, name)
        XCTAssertTrue(mac.posted.isEmpty, "\(name): nothing went to the dialog")
        XCTAssertFalse(logged("paste ", "menu ", "focus ", "set "), "\(name): \(mac.log)")
        XCTAssertTrue(mac.log.contains("activate 200") && mac.log.contains("raise 7"), "\(name): the window was raised before the dialog was there: \(mac.log)")
      }
    }
  }

  // MARK: behind

  func testBehindKeysTextAndAPasteAreRefusedWhateverElseTheAppSaysOfItsFocus() {
    let says: [(name: String, focus: KeyFocus?)] = [
      ("nothing", nil),
      ("its main window, which is the target", KeyFocus(element: .none, focused: .none, main: .id(7), onScreen: [7, 9])),
      ("its focused element, in the target", KeyFocus(element: .id(7), focused: .none, main: .id(7), onScreen: [7, 9])),
      ("its focused element, in the dialog", KeyFocus(element: .id(9), focused: .none, main: .id(7), onScreen: [7, 9])),
    ]
    let byKeys: (name: String, run: () throws -> Any) =
      ("a value sent by keys", { try self.act(.setValue, self.ref("field")) { $0.text = "hi"; $0.method = .event } })
    for s in says {
      for c in keyActs(.auto) + [byKeys] {
        unnamed(says: s.focus)
        mac.candidates = [("field", mac.nodes["field"]!, false, true, 7)]   // the field is there to be clicked for the keyboard
        let e = refusal(c.run)
        let name = "\(c.name), the app says \(s.name)"
        assertBlocked(e, inFront: false, name)
        XCTAssertEqual(e?.detail, behind, name)
        XCTAssertEqual(sent(e), false, name)
        XCTAssertNil(e?.extra["focus_click"], name)
        XCTAssertFalse(logged("focus ", "set "), "\(name): \(mac.log)")
      }
    }
    // The Return of a confirm. A field with no confirm action needs it, and is asked before its value is written.
    unnamed()
    let unwritten = refusal { try self.act(.setValue, self.ref("field")) { $0.text = "5"; $0.confirm = true } }
    assertBlocked(unwritten, inFront: false, "a confirm that needs Return")
    XCTAssertEqual(unwritten?.detail, behind)
    XCTAssertEqual(sent(unwritten), false)
    XCTAssertEqual(mac.values["field"], "")
    XCTAssertFalse(logged("focus ", "set "), "\(mac.log)")
    // One whose confirm action turns out not to work has its value written by then, and says so.
    unnamed()
    mac.nodes["field"]!.actions = ["AXConfirm"]; mac.performResults["AXConfirm"] = .unsupported("refused")
    let written = refusal { try self.act(.setValue, self.ref("field")) { $0.text = "5"; $0.confirm = true } }
    assertBlocked(written, inFront: false, "the Return after a confirm action that is refused")
    XCTAssertEqual(written?.detail, "nothing was submitted: \(behind)")
    XCTAssertEqual(sent(written), true)
    XCTAssertEqual(mac.values["field"], "5")
  }

  // MARK: between keys

  func testADialogThatComesUpBetweenKeysHoldsTheRest() throws {
    let text = "all aboard at nine sharp"   // 24 characters: the keyboard is looked at before the 9th
    for foreground in [false, true] {
      let method: InputMethod = foreground ? .foreground : .auto
      let name = foreground ? "in front" : "behind"
      // Between two key combinations.
      unnamed(appInFront: foreground, says: mainOnly, dialog: false)
      dialogComesUp(atKey: 1)
      var e = refusal { try self.act(.keys, nil) { $0.keys = self.keys("down return"); $0.method = method } }
      XCTAssertEqual(e?.code, .failed, name)
      XCTAssertEqual(e?.extra["reason"] as? String, "focus_changed", name)
      XCTAssertEqual(e?.retryable, false, name)
      XCTAssertEqual(blockedBy(e), 9, "\(name): the refusal names the dialog")
      XCTAssertEqual(e?.extra["combos_sent"] as? Int, 1, name)
      XCTAssertEqual(e?.detail, left, name)
      XCTAssertEqual(keysDown, 1, "\(name): the Return did not go to the dialog")
      // In a text.
      unnamed(appInFront: foreground, says: mainOnly, dialog: false)
      dialogComesUp(atKey: 3)
      e = refusal { try self.act(.type, nil) { $0.text = text; $0.method = method } }
      XCTAssertEqual(e?.code, .failed, name)
      XCTAssertEqual(e?.extra["reason"] as? String, "focus_changed", name)
      XCTAssertEqual(blockedBy(e), 9, name)
      XCTAssertEqual(e?.extra["typed_chars"] as? Int, 8, name)
      XCTAssertEqual(e?.detail, left, name)
      XCTAssertEqual(keysDown, 8, name)
      // With no dialog the same keys all go.
      unnamed(appInFront: foreground, says: mainOnly, dialog: false)
      _ = try act(.keys, nil) { $0.keys = self.keys("down return"); $0.method = method }
      _ = try act(.type, nil) { $0.text = text; $0.method = method }
      XCTAssertEqual(keysDown, 2 + text.count, name)
    }
    // Behind, an app that stops answering as its dialog comes up: the dialog is the answer, before the look that
    // was not answered.
    unnamed(says: mainOnly, dialog: false)
    dialogComesUp(atKey: 3) { [unowned self] in self.mac.keyFocusReply = nil }
    let busy = refusal { try self.act(.type, nil) { $0.text = text } }
    XCTAssertEqual(busy?.extra["reason"] as? String, "focus_changed")
    XCTAssertEqual(blockedBy(busy), 9)
    XCTAssertEqual(busy?.extra["typed_chars"] as? Int, 8)
  }

  // MARK: what stays as it was

  func testWithNoDialogAnAppThatNamesNoFocusedWindowIsReadAsBefore() throws {
    // In front it is taken at its pid: the window is raised and the keys go.
    unnamed(dialog: false)
    let reply = try act(.keys, nil) { $0.keys = self.keys("return"); $0.method = .foreground }
    XCTAssertEqual(keysDown, 1)
    XCTAssertEqual(reply["took_focus"] as? Bool, true)
    XCTAssertTrue(mac.log.contains("raise 7"), "\(mac.log)")
    // Behind, what else it says of its focus decides. Nothing to go by is refused with the way that works.
    unnamed(dialog: false)
    let silent = refusal { try self.act(.keys, nil) { $0.keys = self.keys("return") } }
    XCTAssertEqual(silent?.code, .needsForeground)
    XCTAssertNil(silent?.extra["reason"])
    XCTAssertEqual(silent?.retryable, true)
    XCTAssertEqual(silent?.detail, "Target does not say which window has keyboard focus, so keys could go elsewhere; retry with method foreground")
    XCTAssertTrue(mac.posted.isEmpty)
    // Its main window alone lets the keys go.
    unnamed(says: mainOnly, dialog: false)
    _ = try act(.keys, nil) { $0.keys = self.keys("return") }
    XCTAssertEqual(keysDown, 1)
    // A window in front that is not modal is no dialog: a palette, a second document.
    let palette = WindowInfo(id: 8, pid: 200, bundle: "com.example.target", app: "Target", title: "Tools", frame: CGRect(x: 800, y: 100, width: 200, height: 300))
    for foreground in [false, true] {
      unnamed(says: mainOnly, dialog: false)
      mac.windows[8] = palette; mac.frontToBack = [8, 7]
      mac.blockerList = [Blocker(window: palette, modal: false)]
      _ = try act(.keys, nil) { $0.keys = self.keys("return"); $0.method = foreground ? .foreground : .auto }
      XCTAssertEqual(keysDown, 1, "in front: \(foreground)")
    }
  }

  /// The window an app names as its key window decides, as before: with the target named, the keys go although a
  /// window marked modal is in front of it, and the reply names that window.
  func testAnAppThatNamesTheTargetAsItsKeyWindowKeepsItsKeys() throws {
    for foreground in [false, true] {
      setUp()
      putDialogUp()
      let reply = try act(.keys, nil) { $0.keys = self.keys("return"); $0.method = foreground ? .foreground : .auto }
      XCTAssertEqual(keysDown, 1, "in front: \(foreground)")
      XCTAssertEqual((reply["blocked_by"] as? JSON)?["window"] as? Int, 9, "in front: \(foreground)")
    }
  }

  func testAPointerIsNotAskedForADialog() throws {
    // A click in front goes as it did, and reads the windows in front of its target as often as it does in an app
    // that names its key window.
    func clickReads(named: Bool) throws -> Int {
      unnamed()
      if named { mac.keyWindow = 7; mac.raiseTakesKey = true }
      _ = try act(.click, .point(CGPoint(x: 20, y: 20))) { $0.method = .foreground }
      XCTAssertTrue(mac.posted.contains { if case .mouse = $0 { return true }; return false }, "the click went (the key window named: \(named))")
      return frontReads
    }
    XCTAssertEqual(try clickReads(named: false), try clickReads(named: true))
    // A pointer step, which raises the window under a lock that a stop takes too: nothing in front is read at all.
    unnamed()
    _ = try runner.pointerStep(lease: "F", window: 7, x: 10, y: 10, left: false, right: false)
    XCTAssertEqual(frontReads, 0, "\(mac.log)")
    XCTAssertTrue(mac.log.contains("raise 7"), "the window was raised for the pointer: \(mac.log)")
  }

  // MARK: what it costs

  /// An act reads the windows in front of its target once before it sends anything, for the `blocked_by` of its
  /// reply. That is all an app that names its focused window is read for. One that names none is read once more at
  /// each look at the keyboard: before the first key, at the raise, and between keys.
  func testWhereNoFocusedWindowIsNamedTheWindowsInFrontAreReadOncePerLook() throws {
    func reads(named: Bool, _ run: () throws -> Any) throws -> Int {
      unnamed(says: mainOnly, dialog: false)
      if named { mac.keyWindow = 7; mac.raiseTakesKey = true }
      _ = try run()
      return frontReads
    }
    let key: () throws -> Any = { try self.act(.keys, nil) { $0.keys = self.keys("return") } }
    XCTAssertEqual(try reads(named: true, key), 1)
    XCTAssertEqual(try reads(named: false, key), 2, "once more, before the key")
    // 18 characters: the keyboard is looked at before the 9th and before the 17th.
    let text: () throws -> Any = { try self.act(.type, nil) { $0.text = "all aboard at nine" } }
    XCTAssertEqual(try reads(named: true, text), 1)
    XCTAssertEqual(try reads(named: false, text), 5, "twice before the first key, and once at each of the two looks")
    let front: () throws -> Any = { try self.act(.keys, nil) { $0.keys = self.keys("down return"); $0.method = .foreground } }
    XCTAssertEqual(try reads(named: true, front), 1)
    XCTAssertEqual(try reads(named: false, front), 4, "before the raise, after it, and at the look between the two keys")
  }
}
