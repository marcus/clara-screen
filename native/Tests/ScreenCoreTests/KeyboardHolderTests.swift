import CoreGraphics
import XCTest
@testable import ScreenCore

/// Which window holds the keys of an app that says which of its windows has the keyboard.
///
/// Keys meant for a window go to the app's key window. Where that is another window, the refusal is about that
/// window, and what it is decides the answer: a dialog keeps the keyboard with the target in front too, and a second
/// window gives it up. A window that only stands in front of the target is not asked.
final class KeyboardHolderTests: XCTestCase {
  var mac: FakeMac!
  var leases: LeaseTable!
  var runner: Runner<FakeMac>!
  let t0 = Date(timeIntervalSince1970: 2_000_000)
  /// A dialog of the app.
  let dialog = WindowInfo(id: 9, pid: 200, bundle: "com.example.target", app: "Target", title: "Save changes?", frame: CGRect(x: 200, y: 200, width: 300, height: 120))
  /// A second document of the app, beside window 7.
  let notes = WindowInfo(id: 8, pid: 200, bundle: "com.example.target", app: "Target", title: "Harbour notes", frame: CGRect(x: 800, y: 100, width: 400, height: 300))
  /// A panel the app floats over its windows at the modal-panel level. It is marked modal and takes no keys.
  let levels = WindowInfo(id: 11, pid: 200, bundle: "com.example.target", app: "Target", title: "Levels", frame: CGRect(x: 400, y: 120, width: 240, height: 80))
  let left = "keyboard focus left window 7 during input, so the remaining keys were not sent"

  override func setUp() {
    mac = FakeMac()
    mac.windows[7] = WindowInfo(id: 7, pid: 200, bundle: "com.example.target", app: "Target", title: "Timetable", frame: CGRect(x: 100, y: 100, width: 600, height: 400))
    mac.nodes["field"] = NodeInfo(role: "AXTextField", value: "", frame: CGRect(x: 150, y: 200, width: 200, height: 24))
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
  private func blockedBy(_ e: ScreenError?) -> Int? { (e?.extra["blocked_by"] as? JSON)?["window"] as? Int }
  private func blockedBy(_ reply: JSON) -> Int? { (reply["blocked_by"] as? JSON)?["window"] as? Int }
  private func sent(_ e: ScreenError?) -> Bool? { e?.extra["input_sent"] as? Bool }
  private func raised() -> Bool { mac.log.contains("raise 7") }

  /// The windows that stand in front of window 7, front to back, each marked modal or not.
  private func inFront(_ windows: (WindowInfo, modal: Bool)...) {
    for (w, _) in windows { mac.windows[w.id] = w }
    mac.blockerList = windows.map { Blocker(window: $0.0, modal: $0.modal) }
  }
  /// Keys and text that name no element, by name.
  private func keyActs(_ method: InputMethod) -> [(name: String, run: () throws -> Any)] {
    [
      ("keys", { try self.act(.keys, nil) { $0.keys = self.keys("return"); $0.method = method } }),
      ("text with no target", { try self.act(.type, nil) { $0.text = "hi"; $0.method = method } }),
    ]
  }

  // MARK: 1. the window that has the keyboard is the one that holds the keys

  /// A window marked modal stands in front of window 7, and the app names another window as its key window: a panel
  /// floated at the modal-panel level, and a second document that has the keyboard. The second document holds the
  /// keys and gives the keyboard up when window 7 comes forward. So the refusal is the one a second window gets: it
  /// sent nothing, and method foreground is the way on. Taken for a dialog, the panel was named as having the
  /// keyboard, and the caller was told that window 7 gets no keys in front either.
  func testAModalWindowThatOnlyStandsInFrontDoesNotHoldTheKeysAnotherWindowHas() throws {
    for c in keyActs(.auto) {
      // The second document is beside window 7, not in front of it.
      setUp(); inFront((levels, modal: true)); mac.windows[8] = notes; mac.keyWindow = 8
      var e = refusal(c.run)
      XCTAssertEqual(e?.code, .needsForeground, c.name)
      XCTAssertEqual(e?.retryable, true, c.name)
      XCTAssertNil(e?.extra["reason"], c.name)
      XCTAssertNil(e?.extra["blocked_by"], c.name)
      XCTAssertEqual(e?.detail, "Target's key window is another window, so keys would go there; retry with method foreground", c.name)
      XCTAssertTrue(mac.posted.isEmpty, c.name)
      // It stands in front of window 7 as well, behind the panel or before it: it is the window named, with the
      // way on beside it.
      for panelFirst in [true, false] {
        setUp(); mac.keyWindow = 8
        if panelFirst { inFront((levels, modal: true), (notes, modal: false)) } else { inFront((notes, modal: false), (levels, modal: true)) }
        e = refusal(c.run)
        let name = "\(c.name), the panel in front of the document: \(panelFirst)"
        XCTAssertEqual(e?.code, .needsForeground, name)
        XCTAssertEqual(e?.retryable, true, name)
        XCTAssertNil(e?.extra["reason"], name)
        XCTAssertEqual(blockedBy(e), 8, name)
        XCTAssertEqual(e?.detail, "window 8 \"Harbour notes\" (Target) has the keyboard, not window 7, so keys would go there; retry with method foreground, or act in window 8", name)
        XCTAssertTrue(mac.posted.isEmpty, name)
      }
    }
  }

  /// Window 7 is a popover of window 8, which keeps the keyboard in front too. Nothing is raised for it: a raise can
  /// close the popover.
  func testKeysForAPopoversOwnWindowAreSentToItsHost() throws {
    for method in [InputMethod.auto, .foreground] {
      for c in keyActs(method) {
        setUp(); mac.windows[8] = notes; mac.keyWindow = 8; mac.raiseTakesKey = false; mac.popoverHosts = [7: 8]
        let e = refusal(c.run)
        XCTAssertEqual(e?.code, .needsForeground, c.name)
        XCTAssertEqual(e?.retryable, false, c.name)
        XCTAssertEqual(e?.extra["reason"] as? String, "blocked", c.name)
        XCTAssertEqual(e?.isExpected, true, c.name)
        XCTAssertEqual(blockedBy(e), 8, c.name)
        XCTAssertEqual(e?.detail, "window 7 is a popover of window 8 \"Harbour notes\" (Target), which has its fields and takes its keys; act in window 8 instead", c.name)
        XCTAssertFalse(raised(), c.name)
        XCTAssertTrue(mac.posted.isEmpty, c.name)
      }
    }
  }

  /// The same windows with method foreground. A window that takes the keyboard when it is raised gets its keys. One
  /// that does not is told which window kept the keyboard, and that the same call may work the next time: a second
  /// document may give it up then, which a dialog does not.
  func testInFrontTheWindowThatKeptTheKeyboardIsNamedPastAModalWindowThatOnlyStandsThere() throws {
    for c in keyActs(.foreground) {
      // The raise takes the keyboard: the keys go.
      setUp(); inFront((levels, modal: true)); mac.windows[8] = notes; mac.keyWindow = 8
      _ = try c.run()
      XCTAssertEqual(keysDown, c.name == "keys" ? 1 : 2, c.name)
      XCTAssertTrue(raised(), "\(c.name): \(mac.log)")
      // The second document keeps the keyboard, from beside window 7.
      setUp(); inFront((levels, modal: true)); mac.windows[8] = notes; mac.keyWindow = 8; mac.raiseTakesKey = false
      var e = refusal(c.run)
      XCTAssertEqual(e?.code, .failed, c.name)
      XCTAssertEqual(e?.retryable, true, c.name)
      XCTAssertNil(e?.extra["reason"], c.name)
      XCTAssertNil(e?.extra["blocked_by"], c.name)
      XCTAssertEqual(e?.detail, "window 8 of Target stayed the key window after raising window 7; nothing was sent", c.name)
      XCTAssertEqual(sent(e), false, c.name)
      XCTAssertTrue(mac.posted.isEmpty, c.name)
      // It keeps it from in front of window 7.
      setUp(); inFront((levels, modal: true), (notes, modal: false)); mac.keyWindow = 8; mac.raiseTakesKey = false
      e = refusal(c.run)
      XCTAssertEqual(e?.code, .failed, c.name)
      XCTAssertEqual(e?.retryable, true, c.name)
      XCTAssertNil(e?.extra["reason"], c.name)
      XCTAssertEqual(blockedBy(e), 8, c.name)
      XCTAssertEqual(e?.detail, "window 8 \"Harbour notes\" (Target) still has the keyboard instead of window 7; nothing was sent. Act in window 8 instead", c.name)
      XCTAssertTrue(mac.posted.isEmpty, c.name)
    }
  }

  /// Of two windows marked modal in front of window 7, the dialog that has the keyboard is the one to act in, behind
  /// and in front: not the panel that stands before it.
  func testOfTwoModalWindowsTheOneThatHasTheKeyboardIsNamed() {
    for c in keyActs(.auto) {
      setUp(); inFront((levels, modal: true), (dialog, modal: true)); mac.keyWindow = 9
      let e = refusal(c.run)
      XCTAssertEqual(e?.code, .needsForeground, c.name)
      XCTAssertEqual(e?.extra["reason"] as? String, "blocked", c.name)
      XCTAssertEqual(e?.retryable, false, c.name)
      XCTAssertEqual(blockedBy(e), 9, c.name)
      XCTAssertEqual(e?.detail, "window 9 \"Save changes?\" (Target) is a dialog and has the keyboard, so keys would not reach window 7 in front either; act in window 9 instead", c.name)
      XCTAssertTrue(mac.posted.isEmpty, c.name)
    }
    for c in keyActs(.foreground) {
      setUp(); inFront((levels, modal: true), (dialog, modal: true)); mac.keyWindow = 9; mac.raiseTakesKey = false
      let e = refusal(c.run)
      XCTAssertEqual(e?.code, .failed, c.name)
      XCTAssertEqual(e?.extra["reason"] as? String, "blocked", c.name)
      XCTAssertEqual(e?.retryable, false, c.name)
      XCTAssertEqual(blockedBy(e), 9, c.name)
      XCTAssertEqual(e?.detail, "window 9 \"Save changes?\" (Target) is a dialog and still has the keyboard instead of window 7; nothing was sent. Act in window 9 instead", c.name)
      XCTAssertTrue(mac.posted.isEmpty, c.name)
    }
  }

  // MARK: 2. an Open or Save panel that kept the keyboard through the raise

  /// An Open panel has the app's keyboard and stands in front of window 7. A panel is never marked modal (Blocker),
  /// and it can be a sheet on another window, which is modal for that window alone. So from behind the refusal
  /// names the panel alone and is one that sent nothing. With method foreground the window is raised, and a panel
  /// that still has the keyboard and still stands in front of it has kept it as a dialog does: the answer is the
  /// dialog's, and not one to send again. It was one to send again, and each time it was, the window was raised
  /// twice for the same answer.
  func testAPanelThatKeptTheKeyboardThroughTheRaiseIsAnsweredAsADialog() {
    let open = WindowInfo(id: 57773, pid: 30442, bundle: Stacking.openSavePanelBundle, app: "Open and Save Panel Service", title: "Open",
                          frame: CGRect(x: 100, y: 100, width: 600, height: 400))
    let panel = "window 57773 \"Open\" (Open and Save Panel Service)"
    for c in keyActs(.foreground) {
      setUp(); inFront((open, modal: false)); mac.keyWindow = 57773; mac.raiseTakesKey = false
      let e = refusal(c.run)
      XCTAssertEqual(e?.code, .failed, c.name)
      XCTAssertEqual(e?.extra["reason"] as? String, "blocked", c.name)
      XCTAssertEqual(e?.retryable, false, c.name)
      XCTAssertEqual(blockedBy(e), 57773, c.name)
      XCTAssertEqual(e?.detail, "\(panel) is a dialog and still has the keyboard instead of window 7; nothing was sent. Act in window 57773 instead", c.name)
      XCTAssertEqual(sent(e), false, c.name)
      XCTAssertTrue(mac.posted.isEmpty, c.name)
      XCTAssertTrue(raised(), "\(c.name): the window was raised before the panel was seen to keep the keyboard: \(mac.log)")
      // A panel that window 7 came in front of, as a Save sheet on another document is: it no longer stands in
      // front, and the answer is the one for a window that kept the keyboard this time.
      setUp(); inFront((open, modal: false)); mac.keyWindow = 57773; mac.raiseTakesKey = false
      mac.onPause = { [unowned self] in if self.raised() { self.mac.blockerList = [] } }
      let passed = refusal(c.run)
      XCTAssertEqual(passed?.code, .failed, c.name)
      XCTAssertNil(passed?.extra["reason"], c.name)
      XCTAssertEqual(passed?.retryable, true, c.name)
      XCTAssertNil(passed?.extra["blocked_by"], c.name)
      XCTAssertEqual(passed?.detail, "window 57773 of Target stayed the key window after raising window 7; nothing was sent", c.name)
      // One that gives the keyboard up when the window is raised is no dialog at all: the keys go.
      setUp(); inFront((open, modal: false)); mac.keyWindow = 57773
      XCTAssertNil(refusal(c.run), c.name)
      XCTAssertEqual(keysDown, c.name == "keys" ? 1 : 2, c.name)
    }
    // Behind, nothing was raised and nothing tells whether the panel would keep the keyboard: the refusal sent
    // nothing and names the panel alone, as it did.
    for c in keyActs(.auto) {
      setUp(); inFront((open, modal: false)); mac.keyWindow = 57773
      let e = refusal(c.run)
      XCTAssertEqual(e?.code, .needsForeground, c.name)
      XCTAssertNil(e?.extra["reason"], c.name)
      XCTAssertEqual(e?.retryable, true, c.name)
      XCTAssertEqual(blockedBy(e), 57773, c.name)
      XCTAssertEqual(e?.detail, "\(panel) has the keyboard, not window 7; act in window 57773 instead", c.name)
      XCTAssertTrue(mac.posted.isEmpty, c.name)
    }
  }

  // MARK: 3. between keys

  /// The keyboard goes to another window of the app between two keys: a dialog comes up, or a key opens a second
  /// document. The rest is not sent, and the refusal names the window that has the keyboard where it stands in
  /// front of window 7, so that the caller knows which window to read. Behind it did. With method foreground it
  /// named nothing for an app that says which window has its keyboard.
  func testTheWindowThatTookTheKeyboardBetweenKeysIsNamedInFrontAsBehind() {
    let text = "all aboard at nine sharp"   // 24 characters: the keyboard is looked at before the 9th
    // As the `n`th key goes down `w` takes the keyboard, and stands in front of window 7 when `stands` says so.
    func takes(_ w: WindowInfo, modal: Bool, stands: Bool = true, atKey n: Int) {
      var downs = 0
      mac.onPost = { [unowned self] e in
        guard case .key(let k) = e, k.down else { return }
        downs += 1
        guard downs == n else { return }
        self.mac.windows[w.id] = w; self.mac.keyWindow = w.id
        if stands { self.mac.blockerList.insert(Blocker(window: w, modal: modal), at: 0) }
      }
    }
    for foreground in [false, true] {
      let method: InputMethod = foreground ? .foreground : .auto
      let name = foreground ? "in front" : "behind"
      func begin() { setUp(); if foreground { mac.front = 200 } }
      let twoKeys: () throws -> Any = { try self.act(.keys, nil) { $0.keys = self.keys("down return"); $0.method = method } }
      // A dialog comes up between two key combinations.
      begin(); takes(dialog, modal: true, atKey: 1)
      var e = refusal(twoKeys)
      XCTAssertEqual(e?.code, .failed, name)
      XCTAssertEqual(e?.extra["reason"] as? String, "focus_changed", name)
      XCTAssertEqual(e?.retryable, false, name)
      XCTAssertEqual(blockedBy(e), 9, "\(name): the refusal names the dialog")
      XCTAssertEqual(e?.extra["combos_sent"] as? Int, 1, name)
      XCTAssertEqual(e?.detail, left, name)
      XCTAssertEqual(keysDown, 1, "\(name): the Return did not go to the dialog")
      // In a text.
      begin(); takes(dialog, modal: true, atKey: 3)
      e = refusal { try self.act(.type, nil) { $0.text = text; $0.method = method } }
      XCTAssertEqual(e?.code, .failed, name)
      XCTAssertEqual(e?.extra["reason"] as? String, "focus_changed", name)
      XCTAssertEqual(blockedBy(e), 9, name)
      XCTAssertEqual(e?.extra["typed_chars"] as? Int, 8, name)
      XCTAssertEqual(e?.detail, left, name)
      XCTAssertEqual(keysDown, 8, name)
      // A second document that a key opened in front of window 7 is named too: it is where the rest would go.
      begin(); takes(notes, modal: false, atKey: 1)
      e = refusal(twoKeys)
      XCTAssertEqual(e?.extra["reason"] as? String, "focus_changed", name)
      XCTAssertEqual(blockedBy(e), 8, name)
      XCTAssertEqual(keysDown, 1, name)
      // A window that took the keyboard and does not stand in front of window 7 is not named. Neither is a panel
      // marked modal that stands there and does not have the keyboard.
      begin(); inFront((levels, modal: true)); takes(notes, modal: false, stands: false, atKey: 1)
      e = refusal(twoKeys)
      XCTAssertEqual(e?.extra["reason"] as? String, "focus_changed", name)
      XCTAssertNil(e?.extra["blocked_by"], name)
      XCTAssertEqual(keysDown, 1, name)
    }
  }

  // MARK: 4. a sheet of the window counts as the window

  /// By design, and said in the documents: where the app names its key window, a sheet, a popover, a dialog or an
  /// alert that belongs to window 7 counts as window 7 (ownsFocusedWindow). Keys and text that name no element go
  /// into it while it has the keyboard, behind and in front. The reply names it in `blocked_by` while it is still
  /// up afterwards, and names no window once a key has closed it. This test holds what is there, so that a change
  /// to either half is a decision.
  func testKeysWithNoTargetGoIntoASheetOfTheWindowWhichTheReplyNamesOnlyWhileItStays() throws {
    let sheet = WindowInfo(id: 55, pid: 200, bundle: "com.example.target", app: "Target", title: "Save", frame: CGRect(x: 200, y: 120, width: 400, height: 200))
    for foreground in [false, true] {
      for modal in [true, false] {
        let method: InputMethod = foreground ? .foreground : .auto
        let name = "\(foreground ? "in front" : "behind"), the sheet marked modal: \(modal)"
        // The app names the sheet as its key window, and the sheet belongs to window 7.
        func sheetUp() {
          setUp(); inFront((sheet, modal: modal)); mac.keyWindow = 55; mac.ownsFocused = true
          if foreground { mac.front = 200 }
        }
        // It stays up: the keys went into it, and the reply names it.
        sheetUp()
        var reply = try act(.keys, nil) { $0.keys = self.keys("down"); $0.method = method }
        XCTAssertEqual(keysDown, 1, name)
        XCTAssertEqual(blockedBy(reply), 55, name)
        sheetUp()
        reply = try act(.type, nil) { $0.text = "hi"; $0.method = method }
        XCTAssertEqual(keysDown, 2, name)
        XCTAssertEqual(blockedBy(reply), 55, name)
        // A Return answers it and it goes: the key went the same way, and the reply names no window.
        sheetUp()
        mac.onPost = { [unowned self] e in
          guard case .key(let k) = e, !k.down else { return }
          self.mac.windows[55] = nil; self.mac.keyWindow = 7; self.mac.ownsFocused = false; self.mac.blockerList = []
        }
        reply = try act(.keys, nil) { $0.keys = self.keys("return"); $0.method = method }
        XCTAssertEqual(keysDown, 1, name)
        XCTAssertNil(reply["blocked_by"], name)
        XCTAssertEqual(reply["input_sent"] as? Bool, true, name)
      }
    }
  }

  // MARK: 5. a sheet of the window in an app that names no focused window

  /// An app that does not say which window has its keyboard is held to what stands in front of the window, and
  /// what it says of its focus reads the same for a sheet of the window as for a dialog in front of it. So a sheet
  /// of window 7 that is marked modal is the dialog in front of it: keys for window 7 are refused, where an app
  /// that names its key window gets them into the sheet. The refusal sends nothing and names the sheet, and the
  /// sheet takes the keys by its own number.
  func testInAnAppThatNamesNoFocusedWindowASheetOfTheWindowMarkedModalIsTheDialogInFront() throws {
    let sheet = WindowInfo(id: 55, pid: 200, bundle: "com.example.target", app: "Target", title: "Save", frame: CGRect(x: 200, y: 120, width: 400, height: 200))
    // What else such an app says of its focus: its focused element, which is in the sheet and so counts as window 7's.
    let inTheSheet = KeyFocus(element: .id(7), focused: .none, main: .id(7), onScreen: [7, 55])
    func unnamed(modal: Bool, appInFront: Bool) {
      setUp(); inFront((sheet, modal: modal))
      mac.keyWindow = nil; mac.raiseTakesKey = false; mac.keyFocusReply = inTheSheet
      mac.frontToBack = [55, 7]
      if appInFront { mac.front = 200 }
    }
    let stands = "window 55 \"Save\" (Target) is a dialog in front of window 7, so keys would not reach window 7"
    for foreground in [false, true] {
      for c in keyActs(foreground ? .foreground : .auto) {
        let name = "\(c.name), \(foreground ? "in front" : "behind")"
        unnamed(modal: true, appInFront: foreground)
        let e = refusal(c.run)
        let code: ErrorCode = foreground ? .failed : .needsForeground
        XCTAssertEqual(e?.code, code, name)
        XCTAssertEqual(e?.extra["reason"] as? String, "blocked", name)
        XCTAssertEqual(e?.retryable, false, name)
        XCTAssertEqual(blockedBy(e), 55, name)
        XCTAssertEqual(e?.detail, foreground ? "\(stands); act in window 55 instead" : "\(stands) in front either; act in window 55 instead", name)
        XCTAssertEqual(sent(e), false, name)
        XCTAssertTrue(mac.posted.isEmpty, name)
        XCTAssertFalse(raised(), "\(name): \(mac.log)")
        // A sheet that is not marked modal is no dialog: the keys go, as they do for an app that names its key window.
        unnamed(modal: false, appInFront: foreground)
        XCTAssertNil(refusal(c.run), name)
        XCTAssertEqual(keysDown, c.name == "keys" ? 1 : 2, name)
      }
    }
    // The way on that the refusal names: the sheet by its own number. In front it is the app's frontmost window,
    // nothing stands in front of it, and it takes the keys.
    unnamed(modal: true, appInFront: true)
    mac.blockerList = []
    try leases.set(Lease(id: "S", agent: Agent(name: "clara", colour: "#0a0"), window: 55, expires: t0.addingTimeInterval(600)))
    var a = ActRequest(op: .keys, window: 55); a.lease = "S"; a.keys = keys("return"); a.method = .foreground
    _ = try sentChecked(runner, mac, a)
    XCTAssertEqual(keysDown, 1)
  }

  // MARK: 6. the focus a toolbar's search field is given before its value is written

  /// A toolbar's search field is given the keyboard before its value is written, so that its editor takes the
  /// write, and only in the app's key window. In an app that does not say which window that is, a dialog of the app
  /// in front of the window has the keyboard: the field is not focused and nothing is written, and the refusal is
  /// the dialog's. With no dialog in front the same app's field is focused and written.
  func testAToolbarSearchFieldIsNotFocusedBehindADialogOfAnAppThatNamesNoFocusedWindow() throws {
    func search(dialogUp: Bool) {
      setUp()
      mac.nodes["field"]!.subrole = "AXSearchField"
      mac.nodes["field"]!.actions = ["AXConfirm"]
      mac.nodes["group"] = NodeInfo(role: "AXGroup")
      mac.nodes["toolbar"] = NodeInfo(role: "AXToolbar")
      mac.parents = ["field": "group", "group": "toolbar"]
      mac.onFocus = { [unowned self] e in self.mac.states[e] = AXState(focused: true) }
      // What such an app says of its focus: its focused element, in window 7.
      mac.keyWindow = nil; mac.keyFocusReply = KeyFocus(element: .id(7), focused: .none, main: .id(7), onScreen: [7, 9])
      mac.frontToBack = [7]
      if dialogUp { inFront((dialog, modal: true)); mac.frontToBack = [9, 7] }
    }
    search(dialogUp: true)
    let e = refusal { try self.act(.setValue, self.ref("field")) { $0.text = "find" } }
    XCTAssertEqual(e?.code, .needsForeground)
    XCTAssertEqual(e?.extra["reason"] as? String, "blocked")
    XCTAssertEqual(e?.retryable, false)
    XCTAssertEqual(blockedBy(e), 9)
    XCTAssertEqual(e?.detail, "window 9 \"Save changes?\" (Target) is a dialog in front of window 7, so keys would not reach window 7 in front either; act in window 9 instead")
    XCTAssertEqual(sent(e), false)
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("focus ") || $0.hasPrefix("set ") }, "\(mac.log)")
    search(dialogUp: false)
    let reply = try act(.setValue, ref("field")) { $0.text = "find" }
    XCTAssertEqual(reply["effect"] as? String, "changed")
    XCTAssertEqual(mac.log.filter { $0.contains("field") }, ["focus field", "set field find"])
  }
}
