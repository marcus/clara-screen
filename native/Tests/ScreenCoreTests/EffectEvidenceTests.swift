import CoreGraphics
import XCTest
@testable import ScreenCore

/// What an effect verdict rests on: the rules, without a runner.
final class EffectEvidenceTests: XCTestCase {
  func testAnyChangeIsChangedAndNamesWhatChanged() {
    var e = Evidence()
    e.same(.pixels)
    e.changed(.focus); e.changed(.chrome); e.changed(.focus)
    XCTAssertEqual(e.effect, .changed)
    XCTAssertEqual(e.basis, [.focus, .chrome], "in the order found, each once, and not what stayed the same")
  }

  func testAComparisonThatStayedTheSameIsNoEffectAndNamesWhatWasCompared() {
    var e = Evidence()
    e.same(.pixels); e.same(.pixels)
    XCTAssertEqual(e.effect, .noEffect)
    XCTAssertEqual(e.basis, [.pixels])
  }

  func testAChangeThatDoesNotSettleItIsUnknownEvenBesideSomethingThatStayedTheSame() {
    var e = Evidence()
    e.unsettled(.pixels)
    XCTAssertEqual(e.effect, .unknown)
    XCTAssertEqual(e.basis, [.pixels])
    e.same(.state)
    XCTAssertEqual(e.effect, .unknown, "something did change, so it is not no_effect")
    XCTAssertEqual(e.basis, [.pixels])
    e.changed(.windowFrame)
    XCTAssertEqual(e.effect, .changed)
    XCTAssertEqual(e.basis, [.windowFrame])
  }

  func testNothingComparedIsUnknownWithNoBasis() {
    var e = Evidence()
    XCTAssertEqual(e.effect, .unknown)
    XCTAssertEqual(e.basis, [])
    e.add(.unknown, .state)
    XCTAssertEqual(e.basis, [], "a reading that could not tell adds nothing")
    e.add(.noEffect, .state)
    XCTAssertEqual(e.effect, .noEffect)
    e.add(.changed, .label)
    XCTAssertEqual(e.effect, .changed)
    XCTAssertEqual(e.basis, [.label])
  }

  func testAWindowAboveTheAppLayerAndThePictureAwayFromThePointAreNotAtTheTarget() {
    XCTAssertEqual(Basis.allCases.filter { !$0.atTarget }, [.windowPixels, .chrome])
    var e = Evidence()
    e.changed(.chrome); e.changed(.windowPixels)
    XCTAssertFalse(e.changedAtTarget)
    e.changed(.focus)
    XCTAssertTrue(e.changedAtTarget)
  }

  func testTheNamesAReplyUses() {
    XCTAssertEqual(Basis.allCases.map(\.rawValue), ["state", "label", "gone", "pixels", "window_pixels", "focus", "chrome", "menu", "windows",
                                                    "window_closed", "window_minimized", "window_frame", "title", "sort"])
  }

  func testThePictureNearThePointCountsBeforeThePictureOfTheWindow() {
    let flat = [UInt8](repeating: 50, count: 400)
    var corner = flat; for i in 0..<50 { corner[i] = 250 }
    XCTAssertEqual(Effect.picture(before: (flat, flat), after: (corner, corner)), .near)
    XCTAssertEqual(Effect.picture(before: (flat, flat), after: (flat, corner)), .near)
    XCTAssertEqual(Effect.picture(before: (flat, flat), after: (corner, flat)), .window)
    XCTAssertEqual(Effect.picture(before: (flat, flat), after: (flat, flat)), .same)
    XCTAssertEqual(Effect.picture(before: (flat, flat), after: ([], [])), .unreadable)
    XCTAssertEqual(Effect.picture(before: (flat, []), after: (flat, [])), .same, "one comparison that could be made is enough")
    // A region the size of a colour capture is compared as colour: a thin outline's hue shows.
    let gray = [UInt8](repeating: 100, count: Effect.rgbRegionBytes)
    var outlined = gray; for p in 0..<12 { outlined[p * 3 + 2] = 120 }
    XCTAssertEqual(Effect.picture(before: (flat, gray), after: (flat, outlined)), .near)
  }

  func testAFocusActIsNoEffectOnlyWhenTheElementAlreadyHadTheFocus() {
    func verdict(_ flag: Effect, had: Bool, moved: Bool) -> String {
      let v = Effect.focusAct(flag: flag, hadFocus: had, appFocusMoved: moved)
      return v.effect.rawValue + (v.basis.map { " " + $0.rawValue } ?? "")
    }
    XCTAssertEqual(verdict(.changed, had: false, moved: false), "changed state")
    XCTAssertEqual(verdict(.changed, had: false, moved: true), "changed state")
    XCTAssertEqual(verdict(.noEffect, had: false, moved: true), "changed focus", "the element does not say it has the focus, the app does")
    XCTAssertEqual(verdict(.unknown, had: false, moved: true), "changed focus")
    XCTAssertEqual(verdict(.noEffect, had: true, moved: false), "no_effect state", "it had the focus already")
    XCTAssertEqual(verdict(.noEffect, had: false, moved: false), "unknown", "a flag that stayed off proves nothing")
    XCTAssertEqual(verdict(.unknown, had: true, moved: false), "unknown")
  }

  // MARK: the menu bar's status windows

  private let displays = [CGRect(x: 0, y: 0, width: 1512, height: 982), CGRect(x: 1512, y: 0, width: 1920, height: 1080)]
  private func window(_ id: UInt32, _ app: String, _ title: String = "", _ frame: CGRect) -> WindowInfo {
    WindowInfo(id: id, pid: Int32(id), bundle: "", app: app, title: title, frame: frame, systemChrome: true)
  }
  private var bar: WindowInfo { window(1, "Window Server", "Menubar", CGRect(x: 0, y: 0, width: 1512, height: 37)) }

  func testAStatusWindowInTheMenuBarIsNotChrome() {
    let clock = window(2, "Harbour Clock", "", CGRect(x: 1380, y: 0, width: 120, height: 37))
    let mark = window(3, "Window Server", "StatusIndicator", CGRect(x: 1340, y: 4, width: 28, height: 28))
    let meter = window(4, "Tide Meter", "", CGRect(x: 1200, y: 6, width: 90, height: 24))
    XCTAssertEqual(StatusBar.chrome([bar, clock, mark, meter], displays: displays), [1], "the bar stays, its status windows do not")
    // A capture mark that comes and goes around a click is no change at all.
    XCTAssertNil(StatusBar.changes(before: StatusBar.chrome([bar, clock], displays: displays),
                                   after: StatusBar.chrome([bar, clock, mark, window(5, "Window Server", "StatusIndicator", CGRect(x: 1308, y: 4, width: 28, height: 28))], displays: displays)))
  }

  func testAPanelOrAMenuBelowTheBarIsStillChrome() {
    let menu = window(6, "Bakery", "", CGRect(x: 40, y: 37, width: 220, height: 30))
    let panel = window(7, "Control Centre", "", CGRect(x: 1180, y: 41, width: 320, height: 400))
    let overBar = window(8, "Bakery", "", CGRect(x: 1180, y: 10, width: 320, height: 400))
    XCTAssertEqual(StatusBar.chrome([bar, menu, panel, overBar], displays: displays), [1, 6, 7, 8])
    let opened = StatusBar.changes(before: StatusBar.chrome([bar], displays: displays), after: StatusBar.chrome([bar, panel], displays: displays))
    XCTAssertEqual(opened?.opened, [7])
  }

  func testAStatusItemTallerThanAThinBarIsStillAStatusWindow() {
    let thin = window(1, "Window Server", "Menubar", CGRect(x: 0, y: 0, width: 1512, height: 24))
    let item = window(2, "Harbour Clock", "", CGRect(x: 1400, y: 0, width: 28, height: 28))
    let tall = window(3, "Harbour Clock", "", CGRect(x: 1300, y: 0, width: 80, height: 40))
    XCTAssertEqual(StatusBar.chrome([thin, item, tall], displays: displays), [1, 3], "a few points over the bar is a status item; more is a panel")
  }

  func testEachDisplaysBarHoldsItsOwnStatusWindows() {
    let second = window(9, "Window Server", "", CGRect(x: 1512, y: 0, width: 1920, height: 25))   // an untitled strip is a bar too
    let item = window(10, "Harbour Clock", "", CGRect(x: 3300, y: 0, width: 60, height: 25))
    XCTAssertEqual(StatusBar.chrome([bar, second, item], displays: displays), [1, 9])
  }

  func testWhereTheBarIsHiddenOnlyTheWindowServersOwnMarksAreStatusWindows() {
    let mark = window(3, "Window Server", "StatusIndicator", CGRect(x: 1470, y: 4, width: 28, height: 28))
    let banner = window(11, "Bakery", "", CGRect(x: 656, y: 0, width: 200, height: 30))
    let backstop = window(12, "Window Server", "", CGRect(x: 0, y: 300, width: 40, height: 40))
    // As small as the mark and in the same place, but an app's own: something that app put there.
    let badge = window(13, "Bakery", "", CGRect(x: 700, y: 4, width: 28, height: 28))
    XCTAssertEqual(StatusBar.chrome([mark, banner, backstop, badge], displays: displays), [11, 12, 13])
    XCTAssertTrue(StatusBar.isStatusWindow(mark, bars: [], displays: displays))
    XCTAssertFalse(StatusBar.isStatusWindow(bar, bars: [bar.frame], displays: displays), "the bar itself is not a status window")
  }
}

extension FakeMac {
  /// The app's windows on screen: every window the fake holds for that process.
  func appWindows(pid: Int32) -> Set<UInt32> { Set(windows.values.filter { $0.pid == pid }.map(\.id)) }
}

/// The runner gathering that evidence, on a Mac in memory: a bakery's order window.
final class EffectEvidenceRunnerTests: XCTestCase {
  var mac: FakeMac!
  var leases: LeaseTable!
  var runner: Runner<FakeMac>!
  let t0 = Date(timeIntervalSince1970: 2_000_000)
  let still = [UInt8](repeating: 50, count: 400)
  /// An eighth of the picture changed: the area around the point.
  var painted: [UInt8] { var p = still; for i in 0..<50 { p[i] = 250 }; return p }
  /// Half a percent changed: enough for the picture of the window, too little for the area around the point.
  var faint: [UInt8] { var p = still; for i in 0..<2 { p[i] = 250 }; return p }
  let at = Target.point(CGPoint(x: 50, y: 50))

  override func setUp() {
    mac = FakeMac()
    mac.windows[7] = WindowInfo(id: 7, pid: 200, bundle: "com.example.bakery", app: "Bakery", title: "Orders", frame: CGRect(x: 100, y: 100, width: 600, height: 400))
    mac.nodes["bake"] = NodeInfo(role: "AXButton", label: "Bake", actions: ["AXPress"], frame: CGRect(x: 150, y: 150, width: 60, height: 30))
    mac.nodes["loaf"] = NodeInfo(role: "AXStaticText", label: "Rye loaf", frame: CGRect(x: 150, y: 200, width: 120, height: 20))
    mac.nodes["glaze"] = NodeInfo(role: "AXCheckBox", label: "Glaze", value: "0", actions: ["AXPress"], frame: CGRect(x: 150, y: 240, width: 80, height: 20))
    mac.nodes["name"] = NodeInfo(role: "AXTextField", label: "Name", value: "", frame: CGRect(x: 150, y: 280, width: 200, height: 24))
    mac.values["glaze"] = "0"
    leases = LeaseTable()
    runner = Runner(platform: mac, leases: leases, refs: RefTable<String>())
    runner.now = { [unowned self] in self.t0 }
    runner.spawn = { _ in }
    try! leases.set(Lease(id: "L", agent: Agent(name: "clara", colour: "#0a0"), window: 7, expires: t0.addingTimeInterval(60)))
  }
  /// The foreground lease, for the acts that use the real pointer: `lease: "F"`.
  private func foregroundLease() throws {
    try leases.set(Lease(id: "F", agent: Agent(name: "clara", colour: "#0a0"), window: nil, expires: t0.addingTimeInterval(60)))
  }

  private func act(_ op: ActOp, _ target: Target?, lease: String = "L", _ edit: (inout ActRequest) -> Void = { _ in }) throws -> JSON {
    var a = ActRequest(op: op, window: 7); a.lease = lease; a.target = target; edit(&a)
    return try sentChecked(runner, mac, a)
  }
  private func ref(_ e: String) -> Target {
    runner.refs.observe(7, size: mac.windows[7]!.frame.size)
    return .ref(runner.refs.ref(for: e, window: 7))
  }
  private func onUp(_ f: @escaping () -> Void) { mac.onPost = { e in if case .mouse(.up, _, _, _, _, _) = e { f() } } }
  /// The verdict and what it rests on, as one line: `changed pixels`, `no_effect state`, `unknown`.
  private func verdict(_ r: JSON) -> String {
    ([r["effect"] as? String ?? "?"] + (r["basis"] as? [String] ?? [])).joined(separator: " ")
  }

  // MARK: a click by point

  func testAPointClickSaysWhatItsVerdictRestsOn() throws {
    mac.probes = [still, painted]
    XCTAssertEqual(verdict(try act(.click, at)), "changed pixels")
    mac.probes = [still, faint]
    XCTAssertEqual(verdict(try act(.click, at)), "changed window_pixels", "the window changed, away from the point")
    mac.probes = [still, still]
    XCTAssertEqual(verdict(try act(.click, at)), "no_effect pixels")
    mac.probes = []
    let blind = try act(.click, at)
    XCTAssertEqual(verdict(blind), "unknown")
    XCTAssertNil(blind["basis"], "nothing was compared, so nothing is named")
  }

  func testFocusChromeAMenuAndAClosedWindowAreNamed() throws {
    mac.focused = "cell-a1"
    mac.probes = [still, still]
    onUp { [unowned self] in mac.focused = "cell-d2" }
    XCTAssertEqual(verdict(try act(.click, at)), "changed focus")
    mac.probes = [still, still]
    onUp { [unowned self] in mac.chrome.insert(4242) }
    XCTAssertEqual(verdict(try act(.click, at)), "changed chrome")
    // Focus is still read when all that changed is a window above the app layer, so the verdict names both.
    mac.probes = [still, still]
    onUp { [unowned self] in mac.chrome.insert(4343); mac.focused = "cell-b7" }
    XCTAssertEqual(verdict(try act(.click, at)), "changed chrome focus")
    mac.nodes["menu"] = NodeInfo(role: "AXMenu")
    mac.probes = [still, still]
    onUp { [unowned self] in mac.openMenuElement = "menu" }
    XCTAssertEqual(verdict(try act(.click, at) { $0.button = .right }), "changed menu")
    mac.openMenuElement = nil
    mac.probes = [still]
    onUp { [unowned self] in mac.windows[7] = nil }
    XCTAssertEqual(verdict(try act(.click, at)), "changed window_closed")
  }

  func testAPictureThatReadsTheSameIsLookedAtTwiceMoreBeforeItCountsAsNoEffect() throws {
    // The view painted its answer after the settle time: the second look sees it.
    mac.probes = [still, still, painted]
    XCTAssertEqual(verdict(try act(.click, at)), "changed pixels")
    XCTAssertTrue(mac.probes.isEmpty)
    // One that never changes is looked at three times in all, and no more.
    mac.probes = [still, still, still, still, still]
    XCTAssertEqual(verdict(try act(.click, at)), "no_effect pixels")
    XCTAssertEqual(mac.probes.count, 1, "one look before, three after")
    // A picture that changed at once is not looked at again.
    mac.probes = [still, painted, still]
    XCTAssertEqual(verdict(try act(.click, at)), "changed pixels")
    XCTAssertEqual(mac.probes.count, 1)
  }

  func testANewTitleBesideAPictureThatReadsTheSameSettlesNothing() throws {
    // An order board that counts its clicks in the window's title and paints nothing for a loaf that is marked
    // already. The picture reads the same at every look, and the reply itself carries the new title. That is not no
    // effect, which asks for the click again. It is no change either: nothing shows that the click is what the
    // title answered.
    mac.probes = [still, still, still, still]
    onUp { [unowned self] in mac.windows[7]!.title = "Orders: 9 clicks" }
    let counted = try act(.click, at)
    XCTAssertEqual(counted["method_used"] as? String, "event")
    XCTAssertEqual(verdict(counted), "unknown title")
    XCTAssertEqual(counted["window_title"] as? String, "Orders: 9 clicks")
    // The same for a click by ref that goes as a pointer event, since a text offers no press.
    mac.probes = [still, still, still, still]
    onUp { [unowned self] in mac.windows[7]!.title = "Orders: 10 clicks" }
    XCTAssertEqual(verdict(try act(.click, ref("loaf"))), "unknown title")
    // A title needs no click to change. One that is new before the first event went out, while the cursor was on
    // its way, reads afterwards as one that the click brought.
    mac.onPost = nil
    mac.probes = [still, still, still, still]
    mac.elapse = { [unowned self] _ in mac.windows[7]!.title = "Orders (loading)" }
    let early = try act(.click, at)
    mac.elapse = nil
    XCTAssertEqual(verdict(early), "unknown title")
    XCTAssertEqual(early["window_title"] as? String, "Orders (loading)")
    // So does one that ticks while the picture is looked at again, and the reply carries that one too.
    mac.probes = [still, still, still, still]
    mac.onPause = { [unowned self] in if mac.paused.last == Effect.lateLookGap { mac.windows[7]!.title = "Orders 12:01" } }
    let late = try act(.click, at)
    mac.onPause = nil
    XCTAssertEqual(verdict(late), "unknown title")
    XCTAssertEqual(late["window_title"] as? String, "Orders 12:01")
    // Nothing that was looked at changed: no effect, as before, and no title in the reply.
    mac.probes = [still, still, still, still]
    let none = try act(.click, at)
    XCTAssertEqual(verdict(none), "no_effect pixels")
    XCTAssertNil(none["window_title"])
    // A picture that changed says so itself. The new title is in the reply and adds nothing to the verdict.
    mac.probes = [still, painted]
    onUp { [unowned self] in mac.windows[7]!.title = "Orders: 12 clicks" }
    let both = try act(.click, at)
    XCTAssertEqual(verdict(both), "changed pixels")
    XCTAssertEqual(both["window_title"] as? String, "Orders: 12 clicks")
    // A click at a point that accessibility pressed was answered by the app, as a press by ref is: there a new
    // title is the change.
    mac.onPost = nil
    mac.candidates = [("bake", mac.nodes["bake"]!, false, false, 7)]
    mac.onPress = { [unowned self] _ in mac.windows[7]!.title = "Orders: baking" }
    let pressed = try act(.click, at)
    XCTAssertEqual(pressed["method_used"] as? String, "ax")
    XCTAssertEqual(verdict(pressed), "changed title")
    XCTAssertEqual(pressed["window_title"] as? String, "Orders: baking")
    // The real pointer's click is a pointer event too: a new title beside its picture settles as little.
    mac.candidates = []; mac.onPress = nil
    mac.probes = [still, still, still, still]
    onUp { [unowned self] in mac.windows[7]!.title = "Orders: 13 clicks" }
    try foregroundLease()
    let front = try act(.click, ref("loaf"), lease: "F") { $0.method = .foreground }
    XCTAssertEqual(front["method_used"] as? String, "foreground")
    XCTAssertEqual(verdict(front), "unknown title")
    XCTAssertEqual(front["window_title"] as? String, "Orders: 13 clicks")
  }

  func testAPointClickAccessibilityPressedIsReadAtWhatItPressed() throws {
    mac.candidates = [("glaze", mac.nodes["glaze"]!, false, false, 7)]
    mac.onPress = { [unowned self] e in mac.values[e] = "1" }
    let ticked = try act(.click, at)
    XCTAssertEqual(ticked["method_used"] as? String, "ax")
    XCTAssertEqual(ticked["picked"] as? String, "checkBox \"Glaze\"")
    XCTAssertEqual(verdict(ticked), "changed state")
    // One that reads the same afterwards says nothing: never no_effect, which would stop the typing that follows a
    // click into a field that has the keyboard already.
    mac.onPress = nil
    XCTAssertEqual(verdict(try act(.click, at)), "unknown")
    mac.candidates = [("name", mac.nodes["name"]!, false, true, 7)]
    mac.states["name"] = AXState(focused: true)
    let again = try act(.click, at)
    XCTAssertEqual(again["picked"] as? String, "textField \"Name\"")
    XCTAssertTrue(mac.log.contains("focus name"))
    XCTAssertEqual(verdict(again), "unknown")
    // The field taking the keyboard is a change.
    mac.states["name"] = AXState(focused: false)
    mac.onFocus = { [unowned self] e in mac.states[e] = AXState(focused: true) }
    XCTAssertEqual(verdict(try act(.click, at)), "changed state")
  }

  // MARK: a click by ref that goes as pointer events

  func testAClickByRefSentAsPointerEventsIsJudgedByThePicture() throws {
    // A text offers no press, so its click is a pointer event at its middle.
    mac.probes = [still, painted]
    let seen = try act(.click, ref("loaf"))
    XCTAssertEqual(seen["method_used"] as? String, "event")
    XCTAssertEqual(verdict(seen), "changed pixels")
    // The view dropped it: nothing changed, and the reply says so instead of unknown.
    mac.probes = [still, still]
    XCTAssertEqual(verdict(try act(.click, ref("loaf"))), "no_effect pixels")
    // With no capture there is nothing to compare.
    mac.probes = []
    XCTAssertEqual(verdict(try act(.click, ref("loaf"))), "unknown")
  }

  func testAClickByRefSentAsPointerEventsAlsoShowsInFocusAndInWindowsAboveTheApp() throws {
    mac.focused = "name"
    mac.probes = [still, still]
    onUp { [unowned self] in mac.focused = "loaf" }
    XCTAssertEqual(verdict(try act(.click, ref("loaf"))), "changed focus")
    // A right click by ref opens its context menu as a window of its own: the picture of the window stays as it was.
    mac.probes = [still, still]; mac.log = []
    onUp { [unowned self] in mac.chrome.insert(5151) }
    let menu = try act(.click, ref("loaf")) { $0.button = .right }
    XCTAssertEqual(verdict(menu), "changed chrome")
    XCTAssertEqual(menu["chrome_opened"] as? [Int], [5151])
    XCTAssertTrue(mac.log.contains("open-menu?"), "a context click by ref reads the menu as one by point does")
    // The real pointer's click on a ref is judged the same way.
    mac.chrome = []; mac.onPost = nil
    mac.probes = [still, still]
    try foregroundLease()
    let front = try act(.click, ref("loaf"), lease: "F") { $0.method = .foreground }
    XCTAssertEqual(front["method_used"] as? String, "foreground")
    XCTAssertEqual(verdict(front), "no_effect pixels")
  }

  func testAPressRefusedOutrightIsJudgedAsThePointerClickItBecomes() throws {
    mac.performResults["AXPress"] = .unsupported("AXError -25206")
    mac.probes = [still, painted]
    let seen = try act(.click, ref("bake"))
    XCTAssertEqual(seen["method_used"] as? String, "event")
    XCTAssertEqual(seen["fallback"] as? String, "event")
    XCTAssertEqual(verdict(seen), "changed pixels")
    mac.probes = [still, still]
    XCTAssertEqual(verdict(try act(.click, ref("bake"))), "no_effect pixels")
    // A press that was delivered spends no capture.
    mac.performResults = [:]
    mac.probes = [still, painted]
    XCTAssertEqual(try act(.click, ref("bake"))["method_used"] as? String, "ax")
    XCTAssertEqual(mac.probes.count, 2)
  }

  // MARK: the ladder's pointer rung, in web content

  private func page() {
    mac.nodes["page"] = NodeInfo(role: "AXWebArea", actions: ["AXPress"], frame: CGRect(x: 100, y: 150, width: 600, height: 350))
    mac.nodes["fares"] = NodeInfo(role: "AXLink", label: "Prices", actions: ["AXPress"], frame: CGRect(x: 150, y: 330, width: 60, height: 20))
    mac.nodes["order"] = NodeInfo(role: "AXButton", label: "Order", actions: ["AXPress"], frame: CGRect(x: 150, y: 370, width: 80, height: 24))
    mac.nodes["ink"] = NodeInfo(role: "AXGroup", frame: CGRect(x: 154, y: 372, width: 72, height: 20))
    mac.parents = ["fares": "page", "order": "page", "ink": "order"]
    mac.webArea = ["fares", "order", "ink"]
    for e in ["fares", "order", "ink"] { mac.states[e] = AXState(expanded: false) }
  }

  func testAWebClickSentAsAPointerEventSaysWhenThePageDroppedIt() throws {
    page()
    mac.probes = [still, still]
    let dropped = try act(.click, ref("fares")) { $0.method = .event }
    XCTAssertEqual(dropped["method_used"] as? String, "event")
    XCTAssertEqual(verdict(dropped), "no_effect pixels")
    mac.probes = [still, painted]
    XCTAssertEqual(verdict(try act(.click, ref("fares")) { $0.method = .event }), "changed pixels")
  }

  func testFocusTheLadderMovedItselfIsNotEvidenceForItsPointerEvent() throws {
    page()
    // The browser is in front and the press is refused outright. Focus lands on a part of the button, which gets
    // no key, so the click goes on as a pointer event, which the page drops.
    mac.front = 200
    mac.performResults["AXPress"] = .unsupported("AXError -25206")
    mac.onFocus = { [unowned self] _ in mac.focused = "ink" }
    mac.probes = [still, still]
    let r = try act(.click, ref("order"))
    XCTAssertEqual(r["method_used"] as? String, "event")
    XCTAssertEqual((r["tried"] as? [JSON])?.map { "\($0["method"] ?? "") \($0["result"] ?? "")" }, ["ax refused", "ax_focus_key focus_elsewhere"])
    XCTAssertEqual(verdict(r), "no_effect pixels", "the keyboard was on the button before the pointer event and still is")
  }

  func testAControlTheLadderSawOpenNamesWhatSaidSo() throws {
    page()
    mac.nodes["size"] = NodeInfo(role: "AXComboBox", label: "Size", actions: ["AXPress"], frame: CGRect(x: 150, y: 410, width: 160, height: 24))
    mac.parents["size"] = "page"
    mac.webArea.insert("size")
    mac.listed["size"] = ["AXExpanded"]
    mac.states["size"] = AXState(expanded: false)
    // Its own state says it opened.
    mac.onPress = { [unowned self] e in mac.states[e]!.expanded = true }
    XCTAssertEqual(verdict(try act(.click, ref("size"))), "changed state")
    // It still reads closed and a menu of the app's is open: a pop-up whose list is a menu, which is a window above
    // the app layer. The verdict names the menu, and the reply the window.
    mac.states["size"] = AXState(expanded: false)
    mac.nodes["menu"] = NodeInfo(role: "AXMenu")
    mac.onPress = { [unowned self] _ in mac.chrome.insert(6262); mac.openMenuElement = "menu" }
    let listed = try act(.click, ref("size"))
    XCTAssertEqual(verdict(listed), "changed menu chrome")
    XCTAssertEqual(listed["chrome_opened"] as? [Int], [6262])
    XCTAssertEqual(listed["still_closed"] as? Bool, true, "the control never said it opened")
    // It opened while the ladder looked and reads closed again once things settled: what was seen stands.
    mac.openMenuElement = nil; mac.chrome = []
    var pauses = 0
    mac.onPress = { [unowned self] e in mac.states[e]!.expanded = true; pauses = 0 }
    mac.onPause = { [unowned self] in pauses += 1; if pauses >= 2 { mac.states["size"]!.expanded = false } }
    let r = try act(.click, ref("size"))
    XCTAssertEqual(r["method_used"] as? String, "ax")
    XCTAssertEqual(verdict(r), "changed state")
  }

  // MARK: an accessibility press by ref

  func testAPressByRefLooksAtWhatItPressedAndItsWindowOnceMore() throws {
    // A plain button's own state says nothing.
    XCTAssertEqual(verdict(try act(.click, ref("bake"))), "unknown")
    mac.onPress = { [unowned self] _ in mac.nodes["bake"]!.label = "Stop" }
    XCTAssertEqual(verdict(try act(.click, ref("bake"))), "changed label")
    mac.onPress = { [unowned self] _ in mac.windows[7]!.title = "Orders: baking" }
    let retitled = try act(.click, ref("bake"))
    XCTAssertEqual(verdict(retitled), "changed title")
    XCTAssertEqual(retitled["window_title"] as? String, "Orders: baking")
    mac.onPress = { [unowned self] _ in mac.windows[7]!.frame.size.height = 300 }
    XCTAssertEqual(verdict(try act(.click, ref("bake"))), "changed window_frame")
    mac.onPress = { [unowned self] _ in mac.windows[7]!.minimized = true }
    XCTAssertEqual(verdict(try act(.click, ref("bake"))), "changed window_minimized")
    mac.windows[7]!.minimized = false
    mac.onPress = { [unowned self] _ in mac.nodes["bake"] = nil }
    XCTAssertEqual(verdict(try act(.click, ref("bake"))), "changed gone")
  }

  func testAPressThatClosedItsWindowSaysSo() throws {
    mac.onPress = { [unowned self] _ in mac.windows[7] = nil; mac.nodes["bake"] = nil }
    XCTAssertEqual(verdict(try act(.click, ref("bake"))), "changed window_closed")
  }

  func testAWindowThatOpenedAsTheTargetClosedDoesNotHideThatItClosed() throws {
    mac.onPress = { [unowned self] _ in
      mac.windows[7] = nil
      mac.windows[8] = WindowInfo(id: 8, pid: 200, bundle: "com.example.bakery", app: "Bakery", title: "Receipt", frame: CGRect(x: 200, y: 160, width: 300, height: 200))
    }
    XCTAssertEqual(verdict(try act(.click, ref("bake"))), "changed window_closed")
  }

  func testKeyboardFocusThatWentElsewhereAfterAPressIsAChange() throws {
    mac.nodes["shelf"] = NodeInfo(role: "AXGroup")
    mac.nodes["icon"] = NodeInfo(role: "AXImage")
    mac.parents = ["bake": "shelf", "icon": "bake"]
    mac.focused = "name"
    mac.onPress = { [unowned self] _ in mac.focused = "loaf" }
    XCTAssertEqual(verdict(try act(.click, ref("bake"))), "changed focus")
    // Focus on what was pressed, inside it or around it is the press itself.
    for own in ["bake", "icon", "shelf"] {
      mac.focused = "name"
      mac.onPress = { [unowned self] _ in mac.focused = own }
      XCTAssertEqual(verdict(try act(.click, ref("bake"))), "unknown", own)
    }
    // A read that failed before and worked after proves nothing.
    mac.focused = nil
    mac.onPress = { [unowned self] _ in mac.focused = "loaf" }
    XCTAssertEqual(verdict(try act(.click, ref("bake"))), "unknown")
  }

  func testAStateThatAnsweredIsNotLookedPast() throws {
    // A checkbox that did not flip is no_effect whatever else moved.
    mac.focused = "name"
    mac.onPress = { [unowned self] _ in mac.focused = "loaf"; mac.windows[7]!.title = "Orders: glazed" }
    XCTAssertEqual(verdict(try act(.click, ref("glaze"))), "no_effect state")
    mac.onPress = { [unowned self] e in mac.values[e] = "1" }
    XCTAssertEqual(verdict(try act(.click, ref("glaze"))), "changed state")
    XCTAssertEqual(verdict(try act(.setValue, ref("name")) { $0.text = "Rye" }), "changed state")
    XCTAssertEqual(verdict(try act(.setValue, ref("name")) { $0.text = "Rye" }), "no_effect state")
  }

  func testAnElementThatNeverAnsweredIsNotCalledGone() throws {
    // The element under the point answers the pick and nothing after it.
    mac.candidates = [("ghost", NodeInfo(role: "AXButton", label: "Ghost", actions: ["AXPress"]), false, false, 7)]
    let r = try act(.click, at)
    XCTAssertEqual(r["picked"] as? String, "button \"Ghost\"")
    XCTAssertEqual(verdict(r), "unknown")
  }

  // MARK: another window of the app

  private func sheetPress() {
    mac.windows[8] = WindowInfo(id: 8, pid: 200, bundle: "com.example.bakery", app: "Bakery", frame: CGRect(x: 200, y: 160, width: 300, height: 200))
    mac.elementWindowSets["bake"] = [7, 8]
    mac.elementWindows["bake"] = 7
    mac.performResults["AXPress"] = AXCode.grade(AXCode.attributeUnsupported, write: false)
  }

  private func sheetRequest(_ target: UInt32) throws -> ActRequest {
    sheetPress()
    if target == 8 {
      leases.clear("L")
      try leases.set(Lease(id: "sheet", agent: Agent(name: "clara", colour: "#0a0"), window: 8, expires: t0.addingTimeInterval(60)))
    }
    runner.refs.observe(target, size: mac.windows[target]!.frame.size)
    var request = ActRequest(op: .click, window: target)
    request.target = .ref(runner.refs.ref(for: "bake", window: target))
    request.lease = target == 7 ? "L" : "sheet"
    return request
  }

  func testSheetPressCannotClaimAUserDismissalOnTheUnleasedWindow() throws {
    for target: UInt32 in [7, 8] {
      for placed in [true, false] {
        setUp()
        let request = try sheetRequest(target)
        mac.onPerform = { [unowned self] _ in
          let when = t0.addingTimeInterval(0.01)
          if placed {
            XCTAssertFalse(leases.noteUserInput(window: target == 7 ? 8 : 7, now: when, kind: target == 7 ? "click" : "key"))
          } else {
            leases.noteUserActivity(now: when)
          }
          mac.windows[8] = nil
          mac.nodes["bake"] = nil
        }
        XCTAssertThrowsError(try runner.act(request)) { error in
          XCTAssertEqual((error as? ScreenError)?.extra["reason"] as? String, "delivery_unknown")
        }
        XCTAssertEqual(mac.log.filter { $0 == "perform bake AXPress" }.count, 1)
        XCTAssertTrue(mac.posted.isEmpty)
      }
    }
  }

  func testSheetPressThatReportsAnAttributeErrorButDismissesTheSheet() throws {
    for target: UInt32 in [7, 8] {
      setUp()
      let request = try sheetRequest(target)
      leases.noteUserActivity(now: t0.addingTimeInterval(-0.1))
      mac.onPerform = { [unowned self] _ in
        mac.onPause = { [unowned self] in mac.windows[8] = nil; mac.nodes["bake"] = nil }
      }
      let reply = try runner.act(request)
      XCTAssertEqual(verdict(reply), target == 7 ? "changed windows" : "changed window_closed")
      XCTAssertEqual(reply["method_used"] as? String, "ax")
      XCTAssertEqual(reply["took_focus"] as? Bool, false)
      XCTAssertEqual(mac.log.filter { $0 == "perform bake AXPress" }.count, 1)
      XCTAssertTrue(mac.posted.isEmpty)
    }
  }

  func testSheetPressNeedsTheSameSheetAndButtonGoneWithOwnerStillPresent() {
    for scenario in ["still open", "button alive", "unread", "owner gone", "unrelated", "other error"] {
      setUp()
      sheetPress()
      if scenario == "unrelated" { mac.elementWindowSets["bake"] = [7] }
      if scenario == "other error" { mac.performResults["AXPress"] = .failed("cannot complete") }
      mac.onPerform = { [unowned self] _ in
        if scenario != "still open" { mac.windows[8] = nil }
        if scenario != "button alive" { mac.nodes["bake"] = nil }
        if scenario == "unread" { mac.liveReadOverride["bake"] = .unresponsive }
        if scenario == "owner gone" { mac.windows[7] = nil }
      }
      XCTAssertThrowsError(try act(.click, ref("bake")), scenario) { error in
        XCTAssertEqual((error as? ScreenError)?.extra["reason"] as? String, "delivery_unknown", scenario)
      }
      XCTAssertEqual(mac.log.filter { $0 == "perform bake AXPress" }.count, 1)
      XCTAssertTrue(mac.posted.isEmpty)
    }
  }

  /// A SwiftUI alert: its button reports window 9, which is never on screen, and window 8 draws it.
  func testAnAlertDrawnByAnotherWindowIsSeenToCloseByThatWindow() throws {
    for (target, closes): (UInt32, Bool) in [(7, true), (7, false), (8, true), (8, false)] {
      setUp()
      let request = try sheetRequest(target)
      mac.elementWindowSets["bake"] = [7, 9]
      mac.sheetHostID = 8
      mac.onPerform = { [unowned self] _ in
        if closes { mac.windows[8] = nil }
        mac.nodes["bake"] = nil
      }
      if closes {
        XCTAssertEqual(verdict(try runner.act(request)), target == 7 ? "changed windows" : "changed window_closed")
      } else {
        XCTAssertThrowsError(try runner.act(request)) { error in
          XCTAssertEqual((error as? ScreenError)?.extra["reason"] as? String, "delivery_unknown")
        }
      }
      XCTAssertEqual(mac.log.filter { $0 == "perform bake AXPress" }.count, 1)
      XCTAssertTrue(mac.posted.isEmpty)
    }
  }

  private func openRow() {
    mac.nodes["folder"] = NodeInfo(role: "AXCell", label: "Recipes", actions: ["AXOpen"], frame: CGRect(x: 10, y: 10, width: 100, height: 20))
    mac.states["folder"] = AXState(selected: false)
    mac.performResults["AXOpen"] = AXCode.grade(AXCode.attributeUnsupported, write: false)
  }

  /// The row in a sheet, window 8, attached to the order window, 7.
  private func openRowInSheet() {
    openRow()
    mac.windows[8] = WindowInfo(id: 8, pid: 200, bundle: "com.example.bakery", app: "Bakery", frame: CGRect(x: 200, y: 160, width: 300, height: 200))
    mac.elementWindowSets["folder"] = [7, 8]
    mac.elementWindows["folder"] = 7
  }

  func testAnOpenOfAFolderThatReportsAnAttributeErrorIsAChangeOnceItsRowIsGone() throws {
    openRow()
    mac.onPerform = { [unowned self] _ in
      mac.onPause = { [unowned self] in mac.nodes["folder"] = nil; mac.states["folder"] = nil }
    }
    let reply = try act(.action, ref("folder")) { $0.action = "open" }
    XCTAssertEqual(verdict(reply), "changed gone")
    XCTAssertEqual(reply["method_used"] as? String, "ax")
    XCTAssertEqual(mac.log.filter { $0 == "perform folder AXOpen" }.count, 1)
    XCTAssertTrue(mac.posted.isEmpty)
  }

  func testAnOpenOfAFileThatReportsAnAttributeErrorIsAChangeOnceItsSheetIsGone() throws {
    for target: UInt32 in [7, 8] {
      setUp()
      openRowInSheet()
      if target == 8 {
        leases.clear("L")
        try leases.set(Lease(id: "sheet", agent: Agent(name: "clara", colour: "#0a0"), window: 8, expires: t0.addingTimeInterval(60)))
      }
      runner.refs.observe(target, size: mac.windows[target]!.frame.size)
      var request = ActRequest(op: .action, window: target)
      request.target = .ref(runner.refs.ref(for: "folder", window: target)); request.action = "open"
      request.lease = target == 7 ? "L" : "sheet"
      // The chosen file's row still answers, and the sheet takes a moment to leave.
      mac.onPerform = { [unowned self] _ in
        var pauses = 0
        mac.onPause = { [unowned self] in pauses += 1; if pauses == 4 { mac.windows[8] = nil } }
      }
      XCTAssertTrue(verdict(try runner.act(request)).hasPrefix(target == 7 ? "changed windows" : "changed window_closed"))
      XCTAssertEqual(mac.log.filter { $0 == "perform folder AXOpen" }.count, 1)
      XCTAssertTrue(mac.posted.isEmpty)
    }
  }

  private func fileRow(selected: Bool = false) {
    mac.nodes["file"] = NodeInfo(role: "AXCell", label: "menu.png", actions: ["AXOpen"], frame: CGRect(x: 10, y: 10, width: 100, height: 20))
    mac.states["file"] = AXState(selected: selected)
  }

  func testASelectionAnOpenPanelHasNotTakenAsksForTheFront() throws {
    fileRow()
    mac.panelIgnores = { true }
    XCTAssertThrowsError(try act(.action, ref("file")) { $0.action = "select" }) { error in
      let e = error as? ScreenError
      XCTAssertEqual(e?.code, .needsForeground)
      XCTAssertEqual(e?.retryable, true)
      XCTAssertEqual(e?.extra["reason"] as? String, "panel_unfocused")
    }
    XCTAssertFalse(mac.log.contains("activate 200"))

    // A panel whose button follows the selection a moment late has taken it.
    setUp()
    fileRow()
    var looks = 0
    mac.panelIgnores = { looks += 1; return looks < 4 }
    let late = try act(.action, ref("file")) { $0.action = "select" }
    XCTAssertEqual(late["selected"] as? Bool, true)
    XCTAssertEqual(late["method_used"] as? String, "ax")
  }

  func testASelectInFrontBringsAnOpenPanelForwardToTakeIt() throws {
    for already in [false, true] {
      setUp()
      try foregroundLease()
      fileRow(selected: already)
      mac.panelIgnores = { [unowned self] in mac.front != 200 }
      let reply = try act(.action, ref("file"), lease: "F") { $0.action = "select"; $0.method = .foreground }
      XCTAssertEqual(reply["method_used"] as? String, "foreground")
      XCTAssertEqual(reply["effect"] as? String, "changed", "already selected: \(already)")
      XCTAssertEqual(reply["selected"] as? Bool, true)
      XCTAssertNil(reply["already"])
      XCTAssertEqual(reply["took_focus"] as? Bool, true)
      XCTAssertEqual(mac.log.filter { $0 == "activate 200" }.count, 1)
      XCTAssertTrue(mac.posted.isEmpty, "no key and no click")
    }

    // A panel that takes selections is left where it is, by method foreground too.
    setUp()
    try foregroundLease()
    fileRow()
    mac.panelIgnores = { false }
    let reply = try act(.action, ref("file"), lease: "F") { $0.action = "select"; $0.method = .foreground }
    XCTAssertEqual(reply["effect"] as? String, "changed")
    XCTAssertFalse(mac.log.contains("activate 200"))
  }

  func testAnOpenThatReportsAnErrorStaysUncertainWithoutThatEvidence() {
    for scenario in ["row alive", "unread", "user active", "user closed the sheet", "switched Spaces", "other error", "no state before"] {
      setUp()
      openRowInSheet()
      if scenario == "other error" { mac.performResults["AXOpen"] = AXCode.grade(AXCode.cannotComplete, write: false) }
      if scenario == "no state before" { mac.unreadableStates.insert("folder") }
      mac.onPerform = { [unowned self] _ in
        if scenario.hasPrefix("user") { leases.noteUserActivity(now: t0.addingTimeInterval(0.01)) }
        switch scenario {
        case "row alive": break
        case "unread": mac.liveReadOverride["folder"] = .unresponsive
        case "user closed the sheet": mac.windows[8] = nil
        case "switched Spaces": mac.windows[7] = nil; mac.windows[8] = nil
        default: mac.nodes["folder"] = nil; mac.states["folder"] = nil
        }
      }
      XCTAssertThrowsError(try act(.action, ref("folder")) { $0.action = "open" }, scenario) { error in
        XCTAssertEqual((error as? ScreenError)?.extra["reason"] as? String, "delivery_unknown", scenario)
      }
      XCTAssertEqual(mac.log.filter { $0 == "perform folder AXOpen" }.count, 1, scenario)
      XCTAssertTrue(mac.posted.isEmpty, scenario)
    }
  }

  func testAnotherWindowOfTheAppThatOpenedOrClosedIsAChange() throws {
    let slip = WindowInfo(id: 8, pid: 200, bundle: "com.example.bakery", app: "Bakery", title: "Packing slip", frame: CGRect(x: 200, y: 160, width: 300, height: 200))
    // A double click on a row that was selected already: the picture stays as it was, and a window opens.
    mac.probes = [still, still]
    onUp { [unowned self] in mac.windows[8] = slip }
    XCTAssertEqual(verdict(try act(.click, ref("loaf")) { $0.count = 2 }), "changed windows")
    // It is there before and after: nothing came or went.
    mac.probes = [still, still]; mac.onPost = nil
    XCTAssertEqual(verdict(try act(.click, ref("loaf"))), "no_effect pixels")
    // A press by ref that closes it, and one that raises it.
    mac.onPress = { [unowned self] _ in mac.windows[8] = nil }
    XCTAssertEqual(verdict(try act(.click, ref("bake"))), "changed windows")
    mac.onPress = { [unowned self] _ in mac.windows[8] = slip }
    XCTAssertEqual(verdict(try act(.click, ref("bake"))), "changed windows")
    // A checkbox that raised a question before it flips: not no_effect.
    mac.windows[8] = nil
    XCTAssertEqual(verdict(try act(.click, ref("glaze"))), "changed windows")
    // Another app's window is not this app's.
    mac.windows[8] = nil
    mac.onPress = { [unowned self] _ in mac.windows[9] = WindowInfo(id: 9, pid: 300, bundle: "com.example.mill", app: "Mill", frame: slip.frame) }
    XCTAssertEqual(verdict(try act(.click, ref("bake"))), "unknown")
  }

  func testAChangeAtTheTargetIsNotLookedPastForOtherWindows() throws {
    // The picture near the point changed: that settles it, and the app's windows are not read again.
    mac.probes = [still, painted]
    onUp { [unowned self] in mac.windows[8] = WindowInfo(id: 8, pid: 200, bundle: "com.example.bakery", app: "Bakery", frame: CGRect(x: 200, y: 160, width: 300, height: 200)) }
    XCTAssertEqual(verdict(try act(.click, at)), "changed pixels")
  }

  // MARK: focus

  func testAFocusActIsJudgedByWhereTheKeyboardEndedUp() throws {
    // The field says it took the focus.
    mac.onFocus = { [unowned self] e in mac.states[e] = AXState(focused: true) }
    XCTAssertEqual(verdict(try act(.focus, ref("name"))), "changed state")
    // It had it already.
    XCTAssertEqual(verdict(try act(.focus, ref("name"))), "no_effect state")
    // An element that never says it has the focus, in an app whose focused element moved to it.
    mac.states["name"] = nil
    mac.focused = "loaf"
    mac.onFocus = { [unowned self] e in mac.focused = e }
    XCTAssertEqual(verdict(try act(.focus, ref("name"))), "changed focus")
    // The app could not say where its focus was before; now it is on the element asked for.
    mac.focused = nil
    XCTAssertEqual(verdict(try act(.focus, ref("name"))), "changed focus")
    // Nothing says the keyboard moved, and nothing says it did not: unknown, where it used to be no_effect.
    mac.focused = "loaf"; mac.onFocus = nil
    XCTAssertEqual(verdict(try act(.focus, ref("name"))), "unknown")
  }

  func testBringingAWindowForwardAndClosingAMenuNameTheirEvidence() throws {
    mac.nodes["menu"] = NodeInfo(role: "AXMenu", actions: ["AXCancel"])
    mac.openMenuElement = "menu"
    let closed = try act(.keys, nil) { $0.keys = [try! Keys.parseCombo("escape")] }
    XCTAssertEqual(closed["method_used"] as? String, "ax_cancel")
    XCTAssertEqual(verdict(closed), "changed menu")
    try foregroundLease()
    XCTAssertEqual(verdict(try act(.focus, nil, lease: "F") { $0.method = .foreground }), "changed focus")
  }

  func testAColumnHeadersVerdictRestsOnTheSort() throws {
    mac.nodes["header"] = NodeInfo(role: "AXColumnHeader", label: "Loaf", actions: ["AXPress"])
    mac.headers["header"] = ColumnHeaderState(direction: "AXAscendingSortDirection")
    XCTAssertEqual(verdict(try act(.press, ref("header")) { $0.method = .ax }), "no_effect sort")
    mac.onPress = { [unowned self] e in mac.headers[e] = ColumnHeaderState(direction: "AXDescendingSortDirection") }
    XCTAssertEqual(verdict(try act(.press, ref("header")) { $0.method = .ax }), "changed sort")
    mac.headers["header"] = ColumnHeaderState(direction: "AXUnknownSortDirection"); mac.onPress = nil
    XCTAssertEqual(verdict(try act(.press, ref("header")) { $0.method = .ax }), "unknown")
  }

  // MARK: drags

  private let from = Target.point(CGPoint(x: 50, y: 50)), to = Target.point(CGPoint(x: 50, y: 250))

  func testADragSentAsWindowEventsIsNotChangedOnThePictureAlone() throws {
    // The page took the press and showed the card lifted; the release never came.
    mac.probes = [still, painted]
    let started = try act(.drag, from) { $0.method = .event; $0.to = self.to }
    XCTAssertEqual(started["method_used"] as? String, "event")
    XCTAssertEqual(verdict(started), "unknown pixels", "the picture changed, which does not show a drop")
    mac.probes = [still, faint]
    XCTAssertEqual(verdict(try act(.drag, from) { $0.method = .event; $0.to = self.to }), "unknown window_pixels")
    // Nothing changed at all.
    mac.probes = [still, still]
    XCTAssertEqual(verdict(try act(.drag, from) { $0.method = .event; $0.to = self.to }), "no_effect pixels")
  }

  func testADragWithTheRealPointerIsJudgedByThePictureAsBefore() throws {
    try foregroundLease()
    mac.probes = [still, painted]
    let seen = try act(.drag, from, lease: "F") { $0.method = .foreground; $0.to = self.to }
    XCTAssertEqual(seen["method_used"] as? String, "foreground")
    XCTAssertEqual(verdict(seen), "changed pixels", "the real pointer's release always arrives")
    mac.probes = [still, still, still, painted]
    XCTAssertEqual(verdict(try act(.drag, from, lease: "F") { $0.method = .foreground; $0.to = self.to }), "changed pixels", "a list that redraws late")
    mac.probes = [still, still]
    XCTAssertEqual(verdict(try act(.drag, from, lease: "F") { $0.method = .foreground; $0.to = self.to }), "no_effect pixels")
  }

  func testADragThatMovedItsWindowSaysSo() throws {
    mac.probes = [still, still]
    onUp { [unowned self] in mac.windows[7]!.frame.origin.x = 180 }
    XCTAssertEqual(verdict(try act(.drag, from) { $0.method = .event; $0.to = self.to }), "changed window_frame")
    // The frame settles it even where the picture changed too and would not.
    mac.windows[7]!.frame.origin.x = 100
    mac.probes = [still, painted]
    XCTAssertEqual(verdict(try act(.drag, from) { $0.method = .event; $0.to = self.to }), "changed window_frame")
  }

  func testADragByRefIsJudgedToo() throws {
    mac.nodes["card"] = NodeInfo(role: "AXGroup", label: "Rye loaf", frame: CGRect(x: 120, y: 140, width: 200, height: 40))
    try foregroundLease()
    mac.probes = [still, painted]
    let r = try act(.drag, ref("card"), lease: "F") { $0.method = .foreground; $0.to = .point(CGPoint(x: 120, y: 250)) }
    XCTAssertEqual(verdict(r), "changed pixels")
    XCTAssertTrue(mac.probes.isEmpty, "the picture at the ref's middle was compared")
    mac.probes = [still, painted]
    XCTAssertEqual(verdict(try act(.drag, ref("card")) { $0.method = .event; $0.to = .point(CGPoint(x: 120, y: 250)) }), "unknown pixels")
  }
}
