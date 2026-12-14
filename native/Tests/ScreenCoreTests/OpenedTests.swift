import CoreGraphics
import XCTest
@testable import ScreenCore

/// The rules for saying what an act opened (Opened), with no desktop.
final class OpenedTests: XCTestCase {
  func testWhatAnOpenSurfaceIsCalled() {
    XCTAssertEqual(Opened.kind(role: "AXSheet", subrole: ""), .sheet)
    XCTAssertEqual(Opened.kind(role: "AXWindow", subrole: "AXDialog"), .dialog)
    XCTAssertEqual(Opened.kind(role: "AXWindow", subrole: "AXSystemDialog"), .dialog)
    XCTAssertEqual(Opened.kind(role: "AXAlert", subrole: ""), .alert)
    XCTAssertEqual(Opened.kind(role: "AXPopover", subrole: ""), .popover)
    XCTAssertEqual(Opened.kind(role: "AXGroup", subrole: "AXPopover"), .popover)
    XCTAssertEqual(Opened.kind(role: "AXMenu", subrole: ""), .menu)
    XCTAssertEqual(Opened.kind(role: "AXSheet", subrole: "AXDialog"), .sheet, "the role speaks before the subrole")
    XCTAssertNil(Opened.kind(role: "AXWindow", subrole: "AXStandardWindow"))
    XCTAssertNil(Opened.kind(role: "AXGroup", subrole: ""))
    XCTAssertEqual(Opened.Kind.allCases.map(\.rawValue), ["sheet", "dialog", "alert", "popover", "menu", "window", "panel"])
  }

  func testASurfaceInAWindowThatCameOpened() {
    // A sheet drawn in window 21, which was not there before.
    let sheet = Opened.pick(surfaces: [21], appeared: [21])
    XCTAssertEqual(sheet.surfaces, [0]); XCTAssertEqual(sheet.windows, [])
    // A sheet that was up already, and an alert of the app's own that came: only the alert's window is named.
    let alert = Opened.pick(surfaces: [21], appeared: [30])
    XCTAssertEqual(alert.surfaces, []); XCTAssertEqual(alert.windows, [30])
    // Two of them, in the order they are listed, and a window beside them.
    let three = Opened.pick(surfaces: [21, 9, 22], appeared: [22, 21, 50])
    XCTAssertEqual(three.surfaces, [0, 2]); XCTAssertEqual(three.windows, [50])
    // Nothing came: nothing opened.
    let none = Opened.pick(surfaces: [21, nil], appeared: [])
    XCTAssertEqual(none.surfaces, []); XCTAssertEqual(none.windows, [])
  }

  func testASurfaceThatNamesNoWindowStandsForTheWindowsNothingElseAccountsFor() {
    // A menu names no window. Its window came, and so did its submenu's.
    let menu = Opened.pick(surfaces: [nil], appeared: [40, 41])
    XCTAssertEqual(menu.surfaces, [0]); XCTAssertEqual(menu.windows, [])
    // Beside a sheet that accounts for the one window that came, a menu did not open.
    let sheetOnly = Opened.pick(surfaces: [21, nil], appeared: [21])
    XCTAssertEqual(sheetOnly.surfaces, [0]); XCTAssertEqual(sheetOnly.windows, [])
    // With a window left over, it did.
    let both = Opened.pick(surfaces: [21, nil], appeared: [21, 40])
    XCTAssertEqual(both.surfaces, [0, 1]); XCTAssertEqual(both.windows, [])
    // With no surface at all every window that came is named, lowest number first.
    let windows = Opened.pick(surfaces: [], appeared: [52, 50])
    XCTAssertEqual(windows.surfaces, []); XCTAssertEqual(windows.windows, [50, 52])
  }

  func testWhichWindowsAreTheAppsDoing() {
    func counts(_ layer: Int, owner: Int32 = 200, appWindow: Bool = false, status: Bool = false, panel: Bool = false) -> Bool {
      Opened.counts(layer: layer, owner: owner, pid: 200, appWindow: appWindow, status: status, panelForApp: panel)
    }
    XCTAssertTrue(counts(0, appWindow: true), "a document, a sheet")
    XCTAssertTrue(counts(3, appWindow: true), "a floating panel")
    XCTAssertTrue(counts(8, appWindow: true), "an alert at the modal-panel layer")
    XCTAssertFalse(counts(0, owner: 300, appWindow: true), "another app's window")
    XCTAssertFalse(counts(0), "a layer 0 surface that is no app window")
    XCTAssertTrue(counts(0, owner: 300, appWindow: true, panel: true), "an Open panel shown for the app")
    XCTAssertTrue(counts(101), "a pop-up menu, a combo box's list")
    XCTAssertFalse(counts(101, owner: 300), "another app's menu")
    XCTAssertFalse(counts(25, status: true), "the app's own status item in the menu bar")
    XCTAssertFalse(counts(200), "a help tag follows the user's pointer")
    XCTAssertFalse(counts(500), "a drag image")
  }

  func testAPanelIsTheAppsWhenItsServiceSaysSoOrElseWhenItLiesOverTheTarget() {
    XCTAssertTrue(Opened.panelIsFor(app: "Library", host: "Library", overTarget: false), "a panel of its own in the middle of the screen")
    XCTAssertFalse(Opened.panelIsFor(app: "Library", host: "Bakery", overTarget: true), "another app's panel that happens to lie over the target")
    XCTAssertTrue(Opened.panelIsFor(app: "Library", host: nil, overTarget: true))
    XCTAssertFalse(Opened.panelIsFor(app: "Library", host: nil, overTarget: false))
  }

  func testAnEntryAsTheReplyListsIt() {
    XCTAssertEqual(Opened.Entry(kind: .sheet, ref: "e41", name: "Renew 3 loans?").json as NSDictionary,
                   ["kind": "sheet", "ref": "e41", "label": "Renew 3 loans?"] as NSDictionary)
    XCTAssertEqual(Opened.Entry(kind: .window, window: 31, name: "Late fees").json as NSDictionary,
                   ["kind": "window", "window": 31, "title": "Late fees"] as NSDictionary)
    XCTAssertEqual(Opened.Entry(kind: .menu, ref: "e9").json as NSDictionary, ["kind": "menu", "ref": "e9"] as NSDictionary,
                   "no name, no key for it")
    let many = (1...6).map { Opened.Entry(kind: .window, window: UInt32($0)) }
    let listed = Opened.listed(many)
    XCTAssertEqual(listed.opened.compactMap { $0["window"] as? Int }, [1, 2, 3, 4])
    XCTAssertEqual(listed.more, 2)
    XCTAssertEqual(Opened.listed(Array(many.prefix(4))).more, 0)
  }

  func testOnlyAnUnclearAnswerCanStillMeanThePressRan() {
    XCTAssertEqual(Opened.unclear(.failed("AXError -25205")), "AXError -25205")
    XCTAssertEqual(Opened.unclear(.stillRunning), "no answer in time")
    XCTAssertNil(Opened.unclear(.ok))
    XCTAssertNil(Opened.unclear(.unsupported("AXError -25206")), "refused outright: it did not run")
    XCTAssertNil(Opened.unclear(.denied), "accessibility is off for the helper: nothing ran")
  }
}

/// The runner saying what an act opened, on a Mac in memory: a lending library's loans window.
final class OpenedRunnerTests: XCTestCase {
  var mac: FakeMac!
  var leases: LeaseTable!
  var runner: Runner<FakeMac>!
  let t0 = Date(timeIntervalSince1970: 2_000_000)
  let still = [UInt8](repeating: 50, count: 400)
  var painted: [UInt8] { var p = still; for i in 0..<50 { p[i] = 250 }; return p }
  let at = Target.point(CGPoint(x: 80, y: 60))

  /// A window of the library's own: a sheet's, an alert's, a menu's.
  private func own(_ id: UInt32, _ title: String = "") -> WindowInfo {
    WindowInfo(id: id, pid: 200, bundle: "com.example.library", app: "Library", title: title, frame: CGRect(x: 220, y: 180, width: 320, height: 160))
  }

  override func setUp() {
    mac = FakeMac()
    mac.windows[7] = WindowInfo(id: 7, pid: 200, bundle: "com.example.library", app: "Library", title: "Loans", frame: CGRect(x: 100, y: 100, width: 600, height: 400))
    mac.nodes["renew"] = NodeInfo(role: "AXButton", label: "Renew all", actions: ["AXPress"], frame: CGRect(x: 150, y: 150, width: 90, height: 30))
    mac.nodes["fees"] = NodeInfo(role: "AXButton", label: "Late fees", actions: ["AXPress"], frame: CGRect(x: 260, y: 150, width: 90, height: 30))
    mac.nodes["branch"] = NodeInfo(role: "AXPopUpButton", label: "Branch", actions: ["AXPress", "AXShowMenu"], frame: CGRect(x: 370, y: 150, width: 120, height: 30))
    mac.nodes["remind"] = NodeInfo(role: "AXCheckBox", label: "Remind me", value: "0", actions: ["AXPress"], frame: CGRect(x: 150, y: 200, width: 110, height: 20))
    mac.nodes["almanac"] = NodeInfo(role: "AXRow", label: "The Tidewater Almanac", actions: ["AXOpen"], frame: CGRect(x: 150, y: 240, width: 400, height: 22))
    mac.values["remind"] = "0"
    // What can come up over the window.
    mac.nodes["sheet"] = NodeInfo(role: "AXSheet", label: "Renew 3 loans?")
    mac.nodes["popover"] = NodeInfo(role: "AXPopover", label: "Due dates")
    mac.nodes["menu"] = NodeInfo(role: "AXMenu")
    leases = LeaseTable()
    runner = Runner(platform: mac, leases: leases, refs: RefTable<String>())
    runner.now = { [unowned self] in self.t0 }
    runner.spawn = { _ in }
    try! leases.set(Lease(id: "L", agent: Agent(name: "clara", colour: "#0a0"), window: 7, expires: t0.addingTimeInterval(60)))
  }

  private func act(_ op: ActOp, _ target: Target?, _ edit: (inout ActRequest) -> Void = { _ in }) throws -> JSON {
    var a = ActRequest(op: op, window: 7); a.lease = "L"; a.target = target; edit(&a)
    return try runner.act(a)
  }
  private func ref(_ e: String) -> Target {
    runner.refs.observe(7, size: mac.windows[7]!.frame.size)
    return .ref(runner.refs.ref(for: e, window: 7))
  }
  private func verdict(_ r: JSON) -> String {
    ([r["effect"] as? String ?? "?"] + (r["basis"] as? [String] ?? [])).joined(separator: " ")
  }
  /// What the reply says opened, one line each: the kind, the element its ref stands for in the target window or
  /// the window's number, and the name in quotes.
  private func opened(_ r: JSON) -> [String] {
    (r["opened"] as? [JSON] ?? []).map { o in
      var line = o["kind"] as? String ?? "?"
      if let ref = o["ref"] as? String { line += " ref:" + ((try? runner.refs.resolve(ref, window: 7)) ?? "?") }
      if let window = o["window"] as? Int { line += " \(window)" }
      if let name = (o["label"] ?? o["title"]) as? String { line += " \"\(name)\"" }
      return line
    }
  }
  private func error(_ f: () throws -> Any) -> ScreenError? {
    do { _ = try f(); return nil } catch { return error as? ScreenError }
  }
  /// The press brings up the sheet, in a window of its own.
  private func sheetComesUp() {
    mac.onPress = { [unowned self] _ in mac.windows[21] = own(21); mac.surfaces = [("sheet", 21)] }
  }

  // MARK: what a press opened

  func testAPressThatBroughtUpASheetNamesItWithARef() throws {
    sheetComesUp()
    let r = try act(.click, ref("renew"))
    XCTAssertEqual(verdict(r), "changed windows")
    XCTAssertEqual(opened(r), ["sheet ref:sheet \"Renew 3 loans?\""])
    XCTAssertNil(r["opened_more"])
    XCTAssertNil(r["ax_error"], "the press answered")
    // The ref is the one a read of the window gives the sheet.
    XCTAssertEqual((r["opened"] as? [JSON])?.first?["ref"] as? String, runner.refs.ref(for: "sheet", window: 7))
  }

  func testNothingIsReadAndNothingIsNamedWhenNoWindowCame() throws {
    let plain = try act(.click, ref("renew"))
    XCTAssertEqual(verdict(plain), "unknown")
    XCTAssertNil(plain["opened"])
    XCTAssertFalse(mac.log.contains("open-surfaces?"), "what is open is read only when a window came")
    // A press that closes the sheet: a change, and nothing opened.
    mac.windows[21] = own(21); mac.surfaces = [("sheet", 21)]
    mac.onPress = { [unowned self] _ in mac.windows[21] = nil; mac.surfaces = [] }
    let closed = try act(.click, ref("renew"))
    XCTAssertEqual(verdict(closed), "changed windows")
    XCTAssertNil(closed["opened"])
    XCTAssertFalse(mac.log.contains("open-surfaces?"))
  }

  func testAWindowOfTheAppsOwnIsNamedByItsNumber() throws {
    mac.onPress = { [unowned self] _ in mac.windows[31] = own(31, "Late fees") }
    let r = try act(.click, ref("fees"))
    XCTAssertEqual(verdict(r), "changed windows")
    XCTAssertEqual(opened(r), ["window 31 \"Late fees\""])
    XCTAssertTrue(mac.log.contains("open-surfaces?"), "read once, to see whether it is a sheet of the target's")
  }

  func testWhatWasOpenAlreadyIsNotNamed() throws {
    // The sheet is up. A press raises an alert of the app's own.
    mac.windows[21] = own(21); mac.surfaces = [("sheet", 21)]
    mac.onPress = { [unowned self] _ in mac.windows[31] = own(31, "Renewal failed") }
    XCTAssertEqual(opened(try act(.click, ref("renew"))), ["window 31 \"Renewal failed\""])
  }

  func testAMenuOrAPopoverThatNamesNoWindowOfItsOwnStandsForTheOneThatCame() throws {
    mac.onPress = { [unowned self] _ in mac.windows[40] = own(40); mac.surfaces = [("menu", nil)] }
    let menu = try act(.click, ref("branch"))
    XCTAssertEqual(verdict(menu), "changed windows")
    XCTAssertEqual(opened(menu), ["menu ref:menu"])
    // A popover that names the target's own window has none of its own to go by either.
    mac.windows[40] = nil
    mac.onPress = { [unowned self] _ in mac.windows[45] = own(45); mac.surfaces = [("popover", 7)] }
    XCTAssertEqual(opened(try act(.click, ref("fees"))), ["popover ref:popover \"Due dates\""])
  }

  func testOnlyWhatHasANameForItIsListedAndALongNameIsCut() throws {
    mac.nodes["pane"] = NodeInfo(role: "AXGroup", label: "Side pane")
    mac.nodes["sheet"] = NodeInfo(role: "AXSheet", label: String(repeating: "Renew the loans of the whole reading group. ", count: 3))
    mac.onPress = { [unowned self] _ in mac.windows[21] = own(21); mac.surfaces = [("pane", 21), ("gone", 21), ("sheet", 21)] }
    let r = try act(.click, ref("renew"))
    XCTAssertEqual((r["opened"] as? [JSON])?.count, 1, "a group is no surface, and an element that is gone has no name")
    let label = (r["opened"] as? [JSON])?.first?["label"] as? String ?? ""
    XCTAssertEqual(label.count, 61)
    XCTAssertTrue(label.hasSuffix("…"))
  }

  func testMoreThanFourAreCounted() throws {
    mac.onPress = { [unowned self] _ in for id in UInt32(31)...36 { mac.windows[id] = own(id, "Loan \(id)") } }
    let r = try act(.click, ref("renew"))
    XCTAssertEqual(opened(r), ["window 31 \"Loan 31\"", "window 32 \"Loan 32\"", "window 33 \"Loan 33\"", "window 34 \"Loan 34\""])
    XCTAssertEqual(r["opened_more"] as? Int, 2)
  }

  func testAnOpenPanelShownForTheAppIsNamedAsAPanel() throws {
    mac.onPress = { [unowned self] _ in
      mac.windows[60] = WindowInfo(id: 60, pid: 900, bundle: Stacking.openSavePanelBundle, app: "Open and Save Panel Service", title: "Open",
                                   frame: CGRect(x: 200, y: 160, width: 400, height: 300))
    }
    let r = try act(.click, ref("fees"))
    XCTAssertEqual(verdict(r), "changed windows")
    XCTAssertEqual(opened(r), ["panel 60 \"Open\""])
  }

  func testAWindowThatCameAsTheTargetClosedIsStillNamed() throws {
    mac.onPress = { [unowned self] _ in mac.windows[7] = nil; mac.windows[31] = own(31, "The Tidewater Almanac") }
    let r = try act(.click, ref("renew"))
    XCTAssertEqual(verdict(r), "changed window_closed")
    XCTAssertEqual(opened(r), ["window 31 \"The Tidewater Almanac\""])
    XCTAssertFalse(mac.log.contains("open-surfaces?"), "nothing is left to read over a window that closed")
  }

  // MARK: clicks by point, state verbs, system chrome

  func testAClickByPointSaysWhatItBroughtUpToo() throws {
    // Accessibility pressed the button under the point.
    mac.candidates = [("fees", mac.nodes["fees"]!, false, false, 7)]
    mac.onPress = { [unowned self] _ in mac.windows[31] = own(31, "Late fees") }
    let pressed = try act(.click, at)
    XCTAssertEqual(verdict(pressed), "changed windows")
    XCTAssertEqual(opened(pressed), ["window 31 \"Late fees\""])
    // Sent as pointer events: the picture changed and a popover came. The verdict rests on both.
    mac.candidates = []; mac.onPress = nil; mac.windows[31] = nil
    mac.probes = [still, painted]
    mac.onPost = { [unowned self] e in
      if case .mouse(.up, _, _, _, _, _) = e { mac.windows[45] = own(45); mac.surfaces = [("popover", 45)] }
    }
    let clicked = try act(.click, at)
    XCTAssertEqual(clicked["method_used"] as? String, "event")
    XCTAssertEqual(verdict(clicked), "changed pixels windows")
    XCTAssertEqual(opened(clicked), ["popover ref:popover \"Due dates\""])
  }

  func testAMenuOfTheAppsAboveItsWindowsIsAWindowAboveTheAppLayerAndOneOfItsWindows() throws {
    // A left click sent as pointer events on the pop-up button. The picture stays as it was, and the app's menu
    // comes up above its windows. A window above the app layer alone could be anyone's; this one is the app's.
    mac.probes = [still, still]
    mac.onPost = { [unowned self] e in
      if case .mouse(.up, _, _, _, _, _) = e { mac.windows[40] = own(40); mac.chrome.insert(40); mac.surfaces = [("menu", nil)] }
    }
    let r = try act(.click, at)
    XCTAssertEqual(r["method_used"] as? String, "event")
    XCTAssertEqual(verdict(r), "changed chrome windows")
    XCTAssertEqual(r["chrome_opened"] as? [Int], [40])
    XCTAssertEqual(opened(r), ["menu ref:menu"])
  }

  func testWhatCameUpIsAChangeAlsoWhereTheTargetIsOnAnotherSpace() throws {
    // The loans window is not on this Space, so its place on the list of what is on screen says nothing. A press
    // in it brings a window of the app's up here.
    mac.windows[7]!.onscreen = false
    mac.onPress = { [unowned self] _ in mac.windows[31] = own(31, "Late fees") }
    let r = try act(.click, ref("fees"))
    XCTAssertEqual(verdict(r), "changed windows")
    XCTAssertEqual(opened(r), ["window 31 \"Late fees\""])
    // With nothing that came, nothing is claimed.
    mac.windows[31] = nil; mac.onPress = nil
    XCTAssertEqual(verdict(try act(.click, ref("fees"))), "unknown")
  }

  func testAStateVerbSaysWhatItBroughtUp() throws {
    // The box asks before it flips: the write is ignored, the press raises a sheet, and the box still reads off.
    mac.ignoredAttrs = ["AXValue"]
    sheetComesUp()
    let asked = try act(.action, ref("remind")) { $0.action = "check" }
    XCTAssertEqual(verdict(asked), "changed windows", "not no_effect: the sheet is the verb's doing")
    XCTAssertEqual(opened(asked), ["sheet ref:sheet \"Renew 3 loans?\""])
  }

  func testAVerbThatSentNothingBroughtNothingUp() throws {
    // The box is on already, so nothing is sent. A window that comes meanwhile is not the verb's doing.
    mac.values["remind"] = "1"
    mac.onPause = { [unowned self] in mac.windows[31] = own(31, "Late fees") }
    let already = try act(.action, ref("remind")) { $0.action = "check" }
    XCTAssertEqual(verdict(already), "no_effect state")
    XCTAssertNil(already["opened"])
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("attr") || $0.hasPrefix("perform") })
  }

  func testSystemChromeKeepsItsOwnReport() throws {
    // A press in the Dock: a window of its process that came is in chrome_opened, not in opened.
    mac.windows[7]!.systemChrome = true
    mac.onPress = { [unowned self] _ in mac.windows[31] = own(31); mac.chrome.insert(31) }
    let r = try act(.click, ref("renew")) { $0.systemChrome = true }
    XCTAssertNil(r["opened"])
    XCTAssertEqual(r["chrome_opened"] as? [Int], [31])
    XCTAssertEqual(verdict(r), "changed chrome")
  }

  // MARK: a press that came back unclear

  func testAPressThatCameBackWithAnErrorWhileAnAlertCameUpIsAPress() throws {
    mac.performResults["AXPress"] = .failed("AXError -25205")
    mac.onPerform = { [unowned self] _ in mac.windows[31] = own(31, "Replace the list?") }
    let r = try act(.click, ref("renew"))
    XCTAssertEqual(r["method_used"] as? String, "ax")
    XCTAssertEqual(verdict(r), "changed windows")
    XCTAssertEqual(opened(r), ["window 31 \"Replace the list?\""])
    XCTAssertEqual(r["ax_error"] as? String, "AXError -25205", "what accessibility answered is kept")
    XCTAssertEqual(mac.log.filter { $0 == "perform renew AXPress" }.count, 1, "never pressed again")
  }

  func testAnAlertThatTakesAMomentIsWaitedFor() throws {
    mac.performResults["AXPress"] = .failed("AXError -25205")
    var pauses = 0
    mac.onPause = { [unowned self] in pauses += 1; if pauses == 3 { mac.windows[31] = own(31, "Replace the list?") } }
    let r = try act(.click, ref("renew"))
    XCTAssertEqual(opened(r), ["window 31 \"Replace the list?\""])
    XCTAssertEqual(r["ax_error"] as? String, "AXError -25205")
  }

  func testAPressThatCameBackWithAnErrorAndBroughtNothingUpStaysUncertain() throws {
    mac.performResults["AXPress"] = .failed("AXError -25205")
    var pauses = 0
    mac.onPause = { pauses += 1 }
    let e = error { try self.act(.click, self.ref("renew")) }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.detail, "press failed (AXError -25205); it may have happened, so read the element before retrying")
    XCTAssertEqual(e?.retryable, false)
    XCTAssertNil(e?.extra["ax_error"])
    XCTAssertEqual(pauses, Opened.looks, "half a second of looking, then the same answer as before")
  }

  func testAPressThatNeverAnsweredWhileAnAlertCameUpIsAPress() throws {
    mac.performResults["AXPress"] = .stillRunning
    XCTAssertEqual(error { try self.act(.click, self.ref("renew")) }?.code, .timeout, "nothing came up: it did not answer, as before")
    mac.onPerform = { [unowned self] _ in mac.windows[31] = own(31, "Replace the list?") }
    let r = try act(.click, ref("renew"))
    XCTAssertEqual(verdict(r), "changed windows")
    XCTAssertEqual(r["ax_error"] as? String, "no answer in time")
  }

  func testAClearAnswerIsNeverSecondGuessed() throws {
    var pauses = 0
    mac.onPause = { pauses += 1 }
    mac.onPerform = { [unowned self] _ in mac.windows[31] = own(31, "Late fees") }
    // Refused outright: a window that came all the same does not make it a press.
    mac.performResults["AXPress"] = .unsupported("AXError -25206")
    let refused = error { try self.act(.click, self.ref("renew")) { $0.method = .ax } }
    XCTAssertEqual(refused?.detail, "press is not supported here (AXError -25206)")
    XCTAssertEqual(pauses, 0, "nothing is waited for")
    // Accessibility is off for the helper.
    mac.windows[31] = nil
    mac.performResults["AXPress"] = .denied
    XCTAssertEqual(error { try self.act(.click, self.ref("renew")) }?.code, .noGrant)
    XCTAssertEqual(pauses, 0)
  }

  func testAnActionOrAMenuAskedForThatCameBackUnclearIsJudgedTheSameWay() throws {
    // A named action.
    mac.performResults["AXOpen"] = .failed("AXError -25205")
    XCTAssertEqual(error { try self.act(.action, self.ref("almanac")) { $0.action = "open" } }?.detail,
                   "open failed (AXError -25205); it may have happened, so read the element before retrying")
    mac.onPerform = { [unowned self] _ in mac.windows[31] = own(31, "The Tidewater Almanac") }
    let openedIt = try act(.action, ref("almanac")) { $0.action = "open" }
    XCTAssertEqual(opened(openedIt), ["window 31 \"The Tidewater Almanac\""])
    XCTAssertEqual(openedIt["ax_error"] as? String, "AXError -25205")
    // A menu asked for through accessibility.
    mac.windows[31] = nil
    mac.performResults["AXShowMenu"] = .failed("AXError -25204")
    mac.onPerform = { [unowned self] _ in mac.windows[40] = own(40); mac.surfaces = [("menu", nil)] }
    let menu = try act(.click, ref("branch")) { $0.button = .right; $0.method = .ax }
    XCTAssertEqual(opened(menu), ["menu ref:menu"])
    XCTAssertEqual(menu["ax_error"] as? String, "AXError -25204")
  }

  func testAMenuThatKeepsItsActionRunningIsNotAnUnclearAnswer() throws {
    // AXShowMenu does not come back while its menu is open. That is how a menu is, and nothing to report.
    mac.performResults["AXShowMenu"] = .stillRunning
    mac.onPerform = { [unowned self] _ in mac.windows[40] = own(40); mac.surfaces = [("menu", nil)] }
    let r = try act(.click, ref("branch")) { $0.button = .right; $0.method = .ax }
    XCTAssertEqual(verdict(r), "changed windows")
    XCTAssertEqual(opened(r), ["menu ref:menu"])
    XCTAssertNil(r["ax_error"])
  }

  func testAPointClickAccessibilityPressedIsJudgedTheSameWay() throws {
    mac.candidates = [("fees", mac.nodes["fees"]!, false, false, 7)]
    mac.performResults["AXPress"] = .failed("AXError -25205")
    XCTAssertEqual(error { try self.act(.click, self.at) }?.code, .failed)
    mac.onPerform = { [unowned self] _ in mac.windows[31] = own(31, "Late fees") }
    let r = try act(.click, at)
    XCTAssertEqual(r["method_used"] as? String, "ax")
    XCTAssertEqual(opened(r), ["window 31 \"Late fees\""])
    XCTAssertTrue(mac.posted.isEmpty, "no pointer event after a press that ran")
    // A right click by point that asks the element under it for its menu, as method ax does.
    mac.windows[31] = nil
    mac.candidates = [("branch", mac.nodes["branch"]!, false, false, 7)]
    mac.performResults["AXShowMenu"] = .failed("AXError -25204")
    mac.onPerform = { [unowned self] _ in mac.windows[40] = own(40); mac.surfaces = [("menu", nil)] }
    let menu = try act(.click, at) { $0.button = .right; $0.method = .ax }
    XCTAssertEqual(menu["method_used"] as? String, "ax")
    XCTAssertEqual(opened(menu), ["menu ref:menu"])
    XCTAssertEqual(menu["ax_error"] as? String, "AXError -25204")
    XCTAssertTrue(mac.posted.isEmpty)
  }

  func testAPressInAPageThatCameBackUnclearEndsTheLadderThere() throws {
    // A button in web content whose press raises the page's own dialog.
    mac.nodes["page"] = NodeInfo(role: "AXWebArea", actions: ["AXPress"], frame: CGRect(x: 100, y: 150, width: 600, height: 350))
    mac.nodes["hold"] = NodeInfo(role: "AXButton", label: "Place hold", actions: ["AXPress"], frame: CGRect(x: 150, y: 370, width: 90, height: 24))
    mac.parents = ["hold": "page"]
    mac.webArea = ["hold"]
    mac.states["hold"] = AXState(expanded: false)
    mac.performResults["AXPress"] = .failed("AXError -25205")
    let uncertain = error { try self.act(.click, self.ref("hold")) }
    XCTAssertEqual(uncertain?.detail, "press failed (AXError -25205); it may have happened, so read the element before retrying")
    mac.log = []
    mac.onPerform = { [unowned self] _ in mac.windows[31] = own(31, "Place a hold?") }
    let r = try act(.click, ref("hold"))
    XCTAssertEqual(r["method_used"] as? String, "ax")
    XCTAssertNil(r["tried"])
    XCTAssertEqual(verdict(r), "changed windows")
    XCTAssertEqual(opened(r), ["window 31 \"Place a hold?\""])
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("focus") }, "no focus and no key into whatever came up")
    XCTAssertTrue(mac.posted.isEmpty)
  }
}
