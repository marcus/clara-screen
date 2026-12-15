import CoreGraphics
import XCTest
@testable import ScreenCore

/// Tests for atomic paste preference and readback verification against macOS Text Replacement corruption (td-a83089).
/// All strings are strictly synthetic.
final class TextReplacementTests: XCTestCase {
  var mac: FakeMac!
  var leases: LeaseTable!
  var runner: Runner<FakeMac>!
  let t0 = Date(timeIntervalSince1970: 2_000_000)

  override func setUp() {
    mac = FakeMac()
    mac.windows[7] = WindowInfo(id: 7, pid: 200, bundle: "com.apple.Safari", app: "Safari",
                                frame: CGRect(x: 100, y: 100, width: 900, height: 700))
    mac.nodes["field"] = NodeInfo(role: "AXTextField", label: "Contact", value: "",
                                  frame: CGRect(x: 150, y: 200, width: 260, height: 28))
    mac.nodes["pw"] = NodeInfo(role: "AXTextField", subrole: "AXSecureTextField", label: "Password",
                               frame: CGRect(x: 150, y: 240, width: 260, height: 28))
    mac.nodes["web"] = NodeInfo(role: "AXWebArea", label: "Form",
                                frame: CGRect(x: 100, y: 140, width: 900, height: 660))
    mac.nodes["outline"] = NodeInfo(role: "AXOutline", label: "Files",
                                    frame: CGRect(x: 120, y: 160, width: 300, height: 400))
    leases = LeaseTable()
    runner = Runner(platform: mac, leases: leases, refs: RefTable<String>())
    runner.now = { [unowned self] in self.t0 }
    runner.spawn = { _ in }
    try! leases.set(Lease(id: "L", agent: Agent(name: "clara", colour: "#0a0"), window: 7,
                          expires: t0.addingTimeInterval(60)))
  }

  private func ref(_ e: String) -> Target {
    runner.refs.observe(7, size: mac.windows[7]!.frame.size)
    return .ref(runner.refs.ref(for: e, window: 7))
  }

  private func act(_ op: ActOp, _ target: Target?, _ edit: (inout ActRequest) -> Void = { _ in }) throws -> JSON {
    var a = ActRequest(op: op, window: 7); a.lease = "L"; a.target = target; edit(&a)
    return try sentChecked(runner, mac, a)
  }

  private func error(_ f: () throws -> Any) -> ScreenError? {
    do { _ = try f(); return nil } catch { return error as? ScreenError }
  }

  /// Simulates a macOS Text Replacement expanding `trigger` -> `expansion` mid-stream during char-by-char CGEvents.
  private func simulateTextReplacement(in field: String, trigger: String, expansion: String, onEachKey: (() -> Void)? = nil) {
    mac.onPost = { [unowned self] ev in
      guard case .key(let k) = ev, k.down, let s = k.unicode else { return }
      var current = self.mac.values[field, default: ""] + s
      if current.hasSuffix(trigger) {
        current.removeLast(trigger.count)
        current += expansion
      }
      self.mac.values[field] = current
      onEachKey?()
    }
  }

  // MARK: set_value fallback

  func testSetValueFallbackPrefersAtomicPasteBeforeEventsToAvoidTextReplacement() throws {
    let synthetic = "abc@example.test"
    mac.values["field"] = ""
    mac.ignoreSetValue = true
    simulateTextReplacement(in: "field", trigger: "abc@", expansion: synthetic)
    mac.onPaste = { [unowned self] text in
      self.mac.values["field"] = text
      return "Edit > Paste"
    }

    let r = try act(.setValue, ref("field")) { $0.text = synthetic }
    XCTAssertEqual(r["method_used"] as? String, "ax_menu")
    XCTAssertEqual(r["fallback"] as? String, "paste")
    XCTAssertEqual(r["menu_item"] as? String, "Edit > Paste")
    XCTAssertEqual(r["effect"] as? String, "changed")
    XCTAssertEqual(mac.values["field"], synthetic)
    XCTAssertTrue(mac.posted.isEmpty, "atomic paste must run before char-by-char CGEvents")
  }

  func testSetValueCharByCharFallbackDetectsTextReplacementCorruptionAndFailsHonestly() throws {
    let synthetic = "abc@example.test"
    mac.values["field"] = ""
    mac.nodes["field"]!.actions = ["AXConfirm"]
    mac.ignoreSetValue = true
    mac.onPaste = nil   // e.g. pasteboard access denied or Edit > Paste unavailable
    simulateTextReplacement(in: "field", trigger: "abc@", expansion: synthetic)

    let e = error { try self.act(.setValue, self.ref("field")) { $0.text = synthetic; $0.confirm = true } }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.retryable, false)
    XCTAssertEqual(e?.extra["reason"] as? String, "value_mismatch")
    XCTAssertEqual(e?.extra["expected_length"] as? Int, synthetic.count)
    XCTAssertEqual(e?.extra["actual_length"] as? Int, "abc@example.testexample.test".count)
    XCTAssertEqual(mac.values["field"], "abc@example.testexample.test")
    XCTAssertFalse(e?.detail.contains("abc@") ?? true, "error detail must never leak typed text")
    XCTAssertFalse(e?.detail.contains("example.test") ?? true, "error detail must never leak field text")
    XCTAssertFalse(mac.log.contains("perform field AXConfirm"), "corrupted text must never be submitted")
  }

  func testSetValueCharByCharCorruptionRepairsViaSelectionWhenAvailableAfterFocus() throws {
    let synthetic = "abc@example.test"
    mac.values["field"] = ""
    mac.ignoreSetValue = true
    mac.onPaste = nil
    mac.selectionResult = .unsupported("needs focus first")
    simulateTextReplacement(in: "field", trigger: "abc@", expansion: synthetic) { [unowned self] in
      // Once focused and edited, selection replacement becomes available for repair.
      self.mac.focused = "field"
      self.mac.selectionResult = .ok
    }

    let r = try act(.setValue, ref("field")) { $0.text = synthetic }
    XCTAssertEqual(r["method_used"] as? String, "ax")
    XCTAssertEqual(r["fallback"] as? String, "selected_text")
    XCTAssertEqual(r["repaired"] as? Bool, true)
    XCTAssertEqual(r["effect"] as? String, "changed")
    XCTAssertEqual(mac.values["field"], synthetic)
  }

  func testSetValuePasteIgnoredIsAMissAndNoKeysFollowIt() throws {
    // A paste that was pressed is the only thing that carries the text. The field reads as before: the paste was not
    // taken, or not yet, or it went elsewhere. Keys after it would put the text there a second time, so none go.
    let synthetic = "abc@example.test"
    mac.values["field"] = "old"
    mac.ignoreSetValue = true
    mac.menu = [(MenuShortcut(char: "A"), "Edit > Select All")]
    mac.onPaste = { _ in "Edit > Paste" }   // ignored: leaves value as "old"
    mac.onPost = { [unowned self] ev in
      guard case .key(let k) = ev, k.down, let s = k.unicode else { return }
      self.mac.values["field", default: ""] += s   // keys would land, if any were sent
    }

    let e = error { try self.act(.setValue, self.ref("field")) { $0.text = synthetic } }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.retryable, false)
    XCTAssertEqual(e?.extra["reason"] as? String, "delivery_unknown")
    XCTAssertEqual(e?.extra["fallback"] as? String, "paste")
    XCTAssertNil(e?.extra["typed_chars"])
    XCTAssertTrue(e?.detail.contains("Edit > Paste was pressed") == true, e?.detail ?? "")
    XCTAssertTrue(e?.detail.contains("method event") == true, "the reply names the way that does not paste: \(e?.detail ?? "")")
    XCTAssertFalse(e?.detail.contains(synthetic) ?? true)
    XCTAssertTrue(mac.posted.isEmpty, "no key followed the paste")
    XCTAssertEqual(mac.values["field"], "old")
    XCTAssertEqual(mac.log.filter { $0 == "menu Edit > Select All" }.count, 1, "and nothing was selected a second time")
    XCTAssertEqual(mac.log.filter { $0.hasPrefix("paste ") }.count, 1)
  }

  func testSetValuePastePartialMismatchDoesNotAppendEventsAndFailsHonestly() throws {
    // Even plain ASCII should get the atomic fallback for a whole-field replacement.
    let synthetic = "sample"
    mac.values["field"] = "old"
    mac.ignoreSetValue = true
    mac.menu = [(MenuShortcut(char: "A"), "Edit > Select All")]
    mac.onPaste = { [unowned self] text in
      // Simulates Select All failing to replace "old" before paste landed.
      self.mac.values["field"] = "old" + text
      return "Edit > Paste"
    }

    let e = error { try self.act(.setValue, self.ref("field")) { $0.text = synthetic } }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.retryable, false)
    XCTAssertEqual(e?.extra["reason"] as? String, "value_mismatch")
    XCTAssertEqual(e?.extra["expected_length"] as? Int, synthetic.count)
    XCTAssertEqual(e?.extra["actual_length"] as? Int, ("old" + synthetic).count)
    XCTAssertTrue(mac.posted.isEmpty, "must not append char-by-char events on top of mismatched paste")
  }

  // MARK: background and foreground type

  func testBackgroundTypeRefPrefersAtomicPasteForReplacementTrigger() throws {
    let synthetic = "abc@example.test"
    mac.values["field"] = ""
    simulateTextReplacement(in: "field", trigger: "abc@", expansion: synthetic)
    mac.onPaste = { [unowned self] text in
      self.mac.values["field"] = text
      return "Edit > Paste"
    }

    let r = try act(.type, ref("field")) { $0.text = synthetic }
    XCTAssertEqual(r["method_used"] as? String, "ax_menu")
    XCTAssertEqual(r["fallback"] as? String, "paste")
    XCTAssertEqual(r["menu_item"] as? String, "Edit > Paste")
    XCTAssertEqual(r["effect"] as? String, "changed")
    XCTAssertEqual(mac.values["field"], synthetic)
    XCTAssertTrue(mac.posted.isEmpty)
  }

  func testForegroundUntargetedTypePrefersAtomicPasteInFocusedTextField() throws {
    let synthetic = "abc@example.test"
    try leases.set(Lease(id: "F", agent: Agent(name: "clara", colour: "#0a0"), window: nil,
                         expires: t0.addingTimeInterval(60)))
    mac.focused = "field"
    mac.values["field"] = ""
    simulateTextReplacement(in: "field", trigger: "abc@", expansion: synthetic)
    mac.onPaste = { [unowned self] text in
      self.mac.values["field"] = text
      return "Edit > Paste"
    }

    let r = try act(.type, nil) { $0.method = .foreground; $0.text = synthetic }
    XCTAssertEqual(r["method_used"] as? String, "foreground", "foreground method_used must stay intact for batch focusHeld")
    XCTAssertEqual(r["fallback"] as? String, "paste")
    XCTAssertEqual(r["menu_item"] as? String, "Edit > Paste")
    XCTAssertEqual(r["effect"] as? String, "changed")
    XCTAssertEqual(mac.values["field"], synthetic)
    XCTAssertTrue(mac.posted.isEmpty)
  }

  func testUntargetedWebKeystrokesSurviveEnabledPasteMenu() throws {
    try leases.set(Lease(id: "F", agent: Agent(name: "clara", colour: "#0a0"), window: nil,
                         expires: t0.addingTimeInterval(60)))
    mac.nodes["canvas"] = NodeInfo(role: "AXGroup")
    mac.webArea.insert("canvas")
    mac.onPaste = { _ in XCTFail("web shortcuts must reach the page as keys"); return "Edit > Paste" }
    for focused in ["web", "canvas"] {
      mac.focused = focused
      for foreground in [false, true] {
        mac.posted = []
        let result = try act(.type, nil) { $0.method = foreground ? .foreground : .auto; $0.text = "g@" }
        XCTAssertEqual(result["method_used"] as? String, foreground ? "foreground" : "event")
        XCTAssertNil(result["fallback"])
        XCTAssertNil(result["menu_item"])
        let keys = mac.posted.compactMap { event -> String? in
          guard case .key(let key) = event, key.down else { return nil }
          return key.unicode
        }
        XCTAssertEqual(keys.joined(), "g@")
      }
    }
  }

  func testOrdinaryTypingUsesEventsInFieldsAndTextAreas() throws {
    mac.nodes["area"] = NodeInfo(role: "AXTextArea")
    mac.onPaste = { _ in XCTFail("ordinary typing must skip the clipboard"); return "Edit > Paste" }
    for field in ["field", "area"] {
      mac.values[field] = ""
      mac.onPost = { [unowned self] event in
        if case .key(let key) = event, key.down, let s = key.unicode { self.mac.values[field, default: ""] += s }
      }
      let result = try act(.type, ref(field)) { $0.text = "echo test" }
      XCTAssertEqual(result["method_used"] as? String, "event")
      XCTAssertNil(result["fallback"])
      XCTAssertEqual(mac.values[field], "echo test")
    }
  }

  func testNonASCIITypePrefersAtomicPasteInTextField() throws {
    mac.values["field"] = ""
    mac.onPaste = { [unowned self] text in
      self.mac.values["field"] = text
      return "Edit > Paste"
    }
    let result = try act(.type, ref("field")) { $0.text = "café" }
    XCTAssertEqual(result["fallback"] as? String, "paste")
    XCTAssertEqual(mac.values["field"], "café")
    XCTAssertTrue(mac.posted.isEmpty)
  }

  func testForegroundTypeDetectsTextReplacementCorruptionWhenPasteUnavailable() throws {
    let synthetic = "abc@example.test"
    try leases.set(Lease(id: "F", agent: Agent(name: "clara", colour: "#0a0"), window: nil,
                         expires: t0.addingTimeInterval(60)))
    mac.focused = "field"
    mac.values["field"] = ""
    mac.onPaste = nil
    simulateTextReplacement(in: "field", trigger: "abc@", expansion: synthetic)

    let e = error { try self.act(.type, nil) { $0.method = .foreground; $0.text = synthetic } }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.retryable, false)
    XCTAssertEqual(e?.extra["reason"] as? String, "value_mismatch")
    XCTAssertEqual(e?.extra["expected_length"] as? Int, synthetic.count)
    XCTAssertEqual(e?.extra["actual_length"] as? Int, "abc@example.testexample.test".count)
    XCTAssertFalse(e?.detail.contains("example.test") ?? true)
  }

  func testNonEmptyFieldTypeDetectsMidStreamExpansionWithoutFalsePositivesOnNormalAppend() throws {
    let synthetic = "abc@example.test"
    mac.values["field"] = "To: "
    mac.onPaste = nil
    mac.onPost = { [unowned self] ev in
      if case .key(let k) = ev, k.down, let s = k.unicode { self.mac.values["field", default: ""] += s }
    }

    let ok = try act(.type, ref("field")) { $0.text = synthetic }
    XCTAssertEqual(ok["effect"] as? String, "changed")
    XCTAssertEqual(mac.values["field"], "To: " + synthetic)

    mac.values["field"] = "To: "
    simulateTextReplacement(in: "field", trigger: "abc@", expansion: synthetic)
    let e = error { try self.act(.type, self.ref("field")) { $0.text = synthetic } }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.extra["reason"] as? String, "value_mismatch")
    XCTAssertEqual(e?.extra["expected_length"] as? Int, ("To: " + synthetic).count)
    XCTAssertEqual(e?.extra["actual_length"] as? Int, ("To: abc@example.testexample.test").count)
    XCTAssertEqual(e?.extra["typed_length"] as? Int, synthetic.count)
  }

  func testAtomicPasteSafetyGates() throws {
    var pasted: [String] = []
    mac.onPaste = { text in pasted.append(text); return "Edit > Paste" }
    mac.values["field"] = ""
    mac.onPost = { [unowned self] ev in
      if case .key(let k) = ev, k.down, let s = k.unicode { self.mac.values["field", default: ""] += s }
    }

    // 1. Single character never uses paste proactively.
    _ = try act(.type, ref("field")) { $0.text = "@" }
    XCTAssertTrue(pasted.isEmpty, "single-char type should not paste proactively: the key carries it")
    XCTAssertFalse(mac.posted.isEmpty)

    // 2. Focus-moving keys (Tab/Return) never use paste.
    mac.posted = []
    pasted = []
    _ = try act(.type, ref("field")) { $0.text = "abc@\tdef" }
    XCTAssertTrue(pasted.isEmpty)
    XCTAssertFalse(mac.posted.isEmpty)

    // 3. Explicit method: .event respects raw key events and never uses paste.
    mac.posted = []
    pasted = []
    mac.values["field"] = ""
    let raw = try act(.type, ref("field")) { $0.method = .event; $0.text = "abc@example.test" }
    XCTAssertEqual(raw["method_used"] as? String, "event")
    XCTAssertTrue(pasted.isEmpty)
    XCTAssertEqual(mac.values["field"], "abc@example.test")

    // 4. Secure fields never touch the pasteboard (targeted or untargeted).
    mac.posted = []
    pasted = []
    mac.takesFocus = ["pw"]   // the app names the password field once the focus is written to it
    _ = try act(.type, ref("pw")) { $0.text = "abc@example.test" }
    XCTAssertTrue(pasted.isEmpty)

    mac.focused = "pw"
    let secErr = error { try self.act(.type, nil) { $0.text = "abc@example.test" } }
    XCTAssertEqual(secErr?.extra["reason"] as? String, "secure_field")
    XCTAssertTrue(pasted.isEmpty)

    // 5. Non-text non-web focused elements (e.g. AXOutline) never paste on untargeted type.
    mac.focused = "outline"
    mac.posted = []
    pasted = []
    _ = try act(.type, nil) { $0.text = "docs@" }
    XCTAssertTrue(pasted.isEmpty)
    XCTAssertFalse(mac.posted.isEmpty)

    // 6. Replacing an identical selection via paste never double-types through sendEvents.
    mac.focused = nil
    mac.posted = []
    pasted = []
    mac.values["field"] = "abc@example.test"
    mac.onPaste = { text in pasted.append(text); return "Edit > Paste" }
    let same = try act(.type, ref("field")) { $0.text = "abc@example.test" }
    XCTAssertEqual(pasted, ["abc@example.test"])
    XCTAssertTrue(mac.posted.isEmpty, "replacing an identical selection must never double-type via events")
    XCTAssertEqual(same["effect"] as? String, "no_effect")
  }
}
