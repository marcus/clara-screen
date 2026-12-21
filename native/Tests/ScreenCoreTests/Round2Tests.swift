// Round 2: one window's listing, the shorter glide, colour effect probes, what a click by point changed beyond its
// pixels (a context menu, a menu, keyboard focus), sheet refs, exact names without a role, skeletons of compact
// panels, and where a capture may be written.
import CoreGraphics
import XCTest
@testable import ScreenCore

final class WindowListingTests: XCTestCase {
  let w = WindowInfo(id: 42, pid: 200, bundle: "com.example.target", app: "Target", title: "Notes",
                     frame: CGRect(x: 10, y: 20, width: 600, height: 400))

  func testOneWindowHasTheShapeOfAnEntryInWindows() {
    let j = w.listing(display: 3, front: true, heldBy: nil)
    XCTAssertEqual(Set(j.keys), ["window", "pid", "bundle", "app", "title", "frame", "display", "front", "minimized", "onscreen"])
    XCTAssertEqual(j["window"] as? Int, 42); XCTAssertEqual(j["pid"] as? Int, 200)
    XCTAssertEqual(j["bundle"] as? String, "com.example.target"); XCTAssertEqual(j["app"] as? String, "Target")
    XCTAssertEqual(j["title"] as? String, "Notes"); XCTAssertEqual(j["display"] as? Int, 3)
    XCTAssertEqual(j["front"] as? Bool, true); XCTAssertEqual(j["minimized"] as? Bool, false); XCTAssertEqual(j["onscreen"] as? Bool, true)
    XCTAssertEqual((j["frame"] as? JSON)?["width"] as? Double, 600)
  }

  func testSystemChromeAndTheHolderAreNamedOnlyWhenTheyApply() {
    var chrome = w; chrome.systemChrome = true; chrome.onscreen = false; chrome.minimized = true
    let j = chrome.listing(display: nil, front: false, heldBy: "clara")
    XCTAssertEqual(j["system_chrome"] as? Bool, true); XCTAssertEqual(j["held_by"] as? String, "clara")
    XCTAssertEqual(j["display"] as? Int, 0, "no display is 0, as windows lists it")
    XCTAssertEqual(j["onscreen"] as? Bool, false); XCTAssertEqual(j["minimized"] as? Bool, true)
    XCTAssertNil(w.listing(display: 1, front: false, heldBy: nil)["system_chrome"])
  }

  /// Two windows with no title, a menu and a sheet, differ in a listing by more than their size.
  func testTheLayerIsListedWhenItIsNotAnOrdinaryWindows() {
    XCTAssertNil(w.listing(display: 1, front: false, heldBy: nil)["layer"], "an ordinary window and a sheet are at 0, which is not said")
    for layer in [3, 8, 101] {
      var raised = w; raised.title = ""; raised.layer = layer; raised.systemChrome = layer > Stacking.maxAppLayer
      let j = raised.listing(display: 1, front: false, heldBy: nil)
      let chrome: Bool? = layer > Stacking.maxAppLayer ? true : nil
      XCTAssertEqual(j["layer"] as? Int, layer)
      XCTAssertEqual(j["system_chrome"] as? Bool, chrome)
    }
    XCTAssertEqual(WindowInfo(id: 7, pid: 1, bundle: "com.example.target", app: "Target", frame: .zero, layer: 101).layer, 101)
  }

  func testAnOpenPanelIsNamedForTheAppItIsShownFor() {
    // The service process's localized names as macOS gives them; the window server's owner name is the service's own.
    XCTAssertEqual(Stacking.panelHost(serviceName: "Open and Save Panel Service (TextEdit)"), "TextEdit")
    XCTAssertEqual(Stacking.panelHost(serviceName: "Open and Save Panel Service (QuickTime Player)"), "QuickTime Player")
    XCTAssertEqual(Stacking.panelHost(serviceName: "Open and Save Panel Service (com.apple.Safari.SandboxBroker (Safari))"), "Safari")
    XCTAssertNil(Stacking.panelHost(serviceName: "Open and Save Panel Service"))
    XCTAssertNil(Stacking.panelHost(serviceName: "Open and Save Panel Service ()"))
    XCTAssertNil(Stacking.panelHost(serviceName: nil))
    let panel = WindowInfo(id: 57773, pid: 30442, bundle: Stacking.openSavePanelBundle, app: "Open and Save Panel Service", title: "Open",
                           frame: CGRect(x: 0, y: 0, width: 600, height: 400))
    XCTAssertEqual(panel.listing(display: 1, front: true, heldBy: nil, panelFor: "TextEdit")["panel_for"] as? String, "TextEdit")
    XCTAssertNil(panel.listing(display: 1, front: true, heldBy: nil)["panel_for"])
    XCTAssertNil(w.listing(display: 1, front: true, heldBy: nil, panelFor: "TextEdit")["panel_for"], "only a panel is named for another app")
  }

  /// window_info's `front` is Stacking.frontWindow over on-screen windows alone, as a listing's is.
  func testFrontComesFromOnScreenWindowsAlone() {
    let other = Stacking.Listed(id: 9, pid: 300, frame: CGRect(x: 0, y: 0, width: 800, height: 600), panel: false)
    let mine = Stacking.Listed(id: w.id, pid: w.pid, frame: w.frame, panel: false)
    func front(_ onscreen: [Stacking.Listed], pid: Int32?) -> Bool {
      w.listing(display: 1, front: Stacking.frontWindow(onscreen, frontPid: pid) == w.id, heldBy: nil)["front"] as? Bool ?? false
    }
    XCTAssertTrue(front([mine, other], pid: 200))
    XCTAssertFalse(front([other, mine], pid: 200), "another app's window covers it")
    XCTAssertFalse(front([mine, other], pid: 300), "its app is not the one in front")
    XCTAssertFalse(front([other], pid: 200), "an off-screen window is never in front")
  }
}

final class GlideDurationTests: XCTestCase {
  func testAGlideTakesBetweenFiftyAndAHundredAndTwentyMilliseconds() {
    let o = CGPoint.zero
    XCTAssertEqual(Glide.duration(from: o, to: o), 0.05, accuracy: 1e-9)
    XCTAssertEqual(Glide.duration(from: o, to: CGPoint(x: 600, y: 0)), 0.1, accuracy: 1e-9)
    XCTAssertEqual(Glide.duration(from: o, to: CGPoint(x: 5000, y: 3000)), 0.12, accuracy: 1e-9, "the longest move is capped")
    var last = 0.0
    for x in stride(from: 0, through: 4000, by: 100) {
      let d = Glide.duration(from: o, to: CGPoint(x: x, y: x / 2))
      XCTAssertTrue((0.05...0.12).contains(d)); XCTAssertGreaterThanOrEqual(d, last, "a longer move never takes less")
      last = d
    }
  }
}

final class EffectRGBTests: XCTestCase {
  /// `side` x `side` pixels of one colour, with the first `n` pixels another.
  func pixels(_ base: (UInt8, UInt8, UInt8), _ n: Int = 0, _ other: (UInt8, UInt8, UInt8) = (0, 0, 0), side: Int = Effect.rgbRegionSide) -> [UInt8] {
    (0..<(side * side)).flatMap { i -> [UInt8] in let c = i < n ? other : base; return [c.0, c.1, c.2] }
  }

  func testAHueChangeOfEqualBrightnessIsSeenInColourAndMissedInGray() {
    // An outline that turns a mid gray into a blue of the same brightness: 0.299 r + 0.587 g + 0.114 b is unchanged.
    let gray: (UInt8, UInt8, UInt8) = (128, 128, 128), blue: (UInt8, UInt8, UInt8) = (88, 128, 233)
    let before = pixels(gray), after = pixels(gray, 12, blue)
    XCTAssertEqual(Effect.differsRGB(before, after), true)
    func luma(_ p: [UInt8]) -> [UInt8] {
      // Typed steps: one expression here is too much for the type checker on some toolchains.
      stride(from: 0, to: p.count, by: 3).map { i -> UInt8 in
        let r = Double(p[i]), g = Double(p[i + 1]), b = Double(p[i + 2])
        let y: Double = 0.299 * r + 0.587 * g + 0.114 * b
        return UInt8(y.rounded())
      }
    }
    XCTAssertEqual(Effect.differs(luma(before), luma(after)), false, "the same change in grayscale is no change at all")
  }

  func testAPixelMovesWhenAnyChannelDoesByMoreThanDelta() {
    let base = pixels((100, 100, 100))
    XCTAssertEqual(Effect.differsRGB(base, pixels((100, 100, 100), 40, (100, 116, 100))), false, "16 is not more than 16")
    XCTAssertEqual(Effect.differsRGB(base, pixels((100, 100, 100), 40, (100, 100, 117))), true)
    XCTAssertEqual(Effect.differsRGB(base, pixels((100, 100, 100), 40, (100, 100, 117)), delta: 30), false)
    // 0.2 % of 2304 pixels is 4.6: four moved pixels are noise, five are a change.
    XCTAssertEqual(Effect.differsRGB(base, pixels((100, 100, 100), 4, (0, 0, 0))), false)
    XCTAssertEqual(Effect.differsRGB(base, pixels((100, 100, 100), 5, (0, 0, 0))), true)
    XCTAssertEqual(Effect.differsRGB(base, base), false)
  }

  func testMismatchedOrBrokenBuffersGiveNoAnswer() {
    XCTAssertNil(Effect.differsRGB([], []))
    XCTAssertNil(Effect.differsRGB([1, 2, 3], [1, 2, 3, 4, 5, 6]))
    XCTAssertNil(Effect.differsRGB([1, 2, 3, 4], [1, 2, 3, 4]), "not whole pixels")
    XCTAssertEqual(Effect.rgbRegionBytes, 48 * 48 * 3)
    // The grayscale comparison stands as it was.
    XCTAssertEqual(Effect.differs([10, 10, 10, 10], [10, 10, 10, 40]), true)
    XCTAssertEqual(Effect.differs([10, 10, 10, 10], [10, 10, 10, 30]), false)
  }
}

final class PointClickEffectTests: XCTestCase {
  var mac: FakeMac!
  var runner: Runner<FakeMac>!
  let t0 = Date(timeIntervalSince1970: 2_000_000)
  let still = [UInt8](repeating: 50, count: 400)
  let at = Target.point(CGPoint(x: 10, y: 10))

  override func setUp() {
    mac = FakeMac()
    mac.windows[7] = WindowInfo(id: 7, pid: 200, bundle: "com.example.target", app: "Target", frame: CGRect(x: 100, y: 100, width: 600, height: 400))
    mac.nodes["ok"] = NodeInfo(role: "AXButton", label: "OK", actions: ["AXPress"], frame: CGRect(x: 150, y: 150, width: 60, height: 30))
    let leases = LeaseTable()
    runner = Runner(platform: mac, leases: leases, refs: RefTable<String>())
    runner.now = { [unowned self] in self.t0 }
    runner.spawn = { _ in }
    try! leases.set(Lease(id: "L", agent: Agent(name: "clara", colour: "#0a0"), window: 7, expires: t0.addingTimeInterval(60)))
  }
  func act(_ target: Target, _ edit: (inout ActRequest) -> Void = { _ in }) throws -> JSON {
    var a = ActRequest(op: .click, window: 7); a.lease = "L"; a.target = target; edit(&a)
    return try sentChecked(runner, mac, a)
  }
  func onUp(_ f: @escaping () -> Void) { mac.onPost = { e in if case .mouse(.up, _, _, _, _, _) = e { f() } } }

  func testARightClickWhoseContextMenuOpensChangedSomething() throws {
    // The window's own pixels are the same: the context menu is a window of its own above the app layer.
    mac.probes = [still, still]
    onUp { [unowned self] in mac.chrome.insert(4242) }
    let r = try act(at) { $0.button = .right }
    XCTAssertEqual(r["method_used"] as? String, "event")
    XCTAssertEqual(r["effect"] as? String, "changed")
    XCTAssertEqual(r["chrome_opened"] as? [Int], [4242])
    // The next click, anywhere, closes it.
    mac.probes = [still, still]
    onUp { [unowned self] in mac.chrome.remove(4242) }
    let closed = try act(at)
    XCTAssertEqual(closed["effect"] as? String, "changed")
    XCTAssertEqual(closed["chrome_closed"] as? [Int], [4242])
  }

  func testAContextMenuThatAnimatesInIsWaitedForOnlyAfterARightClick() throws {
    mac.probes = [still, still]
    onUp { [unowned self] in
      // It shows on the third look after the settle: the read after it, then two polls.
      let from = mac.chromeReads
      mac.onPause = { if self.mac.chromeReads - from == 2 { self.mac.chrome.insert(4242) } }
    }
    XCTAssertEqual(try act(at) { $0.button = .right }["effect"] as? String, "changed")

    // A right click that opens nothing looks four more times and no more, then keeps its verdict.
    mac.chrome = []; mac.onPost = nil; mac.onPause = nil; mac.probes = [still, still]; mac.chromeReads = 0
    let nothing = try act(at) { $0.button = .right }
    XCTAssertEqual(nothing["effect"] as? String, "no_effect")
    XCTAssertEqual(mac.chromeReads, 6, "before, after, and four polls")
    XCTAssertNil(nothing["chrome_opened"])

    // A left click never waits: one read before and one after.
    mac.probes = [still, still]; mac.chromeReads = 0
    XCTAssertEqual(try act(at)["effect"] as? String, "no_effect")
    XCTAssertEqual(mac.chromeReads, 2)

    // A click that already changed its pixels does not wait either.
    var changed = still; for i in 0..<50 { changed[i] = 250 }
    mac.probes = [still, changed]; mac.chromeReads = 0
    XCTAssertEqual(try act(at) { $0.button = .right }["effect"] as? String, "changed")
    XCTAssertEqual(mac.chromeReads, 2)
  }

  func testAMenuThatOpenedIsAChangeAndOneAlreadyOpenIsNot() throws {
    mac.nodes["menu"] = NodeInfo(role: "AXMenu")
    mac.probes = [still, still]
    onUp { [unowned self] in mac.openMenuElement = "menu" }
    XCTAssertEqual(try act(at) { $0.button = .right }["effect"] as? String, "changed")
    // It was open before this click and still is: the click did not open it.
    mac.probes = [still, still]; mac.onPost = nil
    XCTAssertEqual(try act(at) { $0.button = .right }["effect"] as? String, "no_effect")
  }

  func testOnlyAContextClickReadsTheAccessibilityMenu() throws {
    // A left click never walks the window for a menu: it stays as fast as before.
    mac.probes = [still, still]; mac.log = []
    XCTAssertEqual(try act(at)["effect"] as? String, "no_effect")
    XCTAssertFalse(mac.log.contains("open-menu?"))
    // A pop-up button's menu still shows: it is a window above the app layer.
    mac.probes = [still, still]
    onUp { [unowned self] in mac.chrome.insert(5151) }
    XCTAssertEqual(try act(at)["effect"] as? String, "changed")
    mac.chrome = []; mac.onPost = nil
    // A control-click is a context click: it reads the menu before and after, and one that opened is a change.
    mac.nodes["menu"] = NodeInfo(role: "AXMenu")
    mac.probes = [still, still]; mac.log = []
    onUp { [unowned self] in mac.openMenuElement = "menu" }
    XCTAssertEqual(try act(at) { $0.mods = [.ctrl] }["effect"] as? String, "changed")
    XCTAssertEqual(mac.log.filter { $0 == "open-menu?" }.count, 2)
  }

  func testKeyboardFocusMovingToAnotherElementIsAChange() throws {
    mac.focused = "cell-a1"
    mac.probes = [still, still]
    onUp { [unowned self] in mac.focused = "cell-d2" }
    XCTAssertEqual(try act(at)["effect"] as? String, "changed")
    // Focus that stays where it was says nothing.
    mac.probes = [still, still]; mac.onPost = nil
    XCTAssertEqual(try act(at)["effect"] as? String, "no_effect")
  }

  func testFocusAppearingCountsOnlyAgainstADefiniteNoEffect() throws {
    mac.focused = nil
    mac.probes = [still, still]
    onUp { [unowned self] in mac.focused = "field" }
    XCTAssertEqual(try act(at)["effect"] as? String, "changed", "the pixels said nothing happened; focus says otherwise")
    // With no capture to compare, a read that failed before and worked after proves nothing.
    mac.focused = nil; mac.probes = []
    XCTAssertEqual(try act(at)["effect"] as? String, "unknown")
    // Two different elements are a change whatever the pixels said.
    mac.focused = "a"; onUp { [unowned self] in mac.focused = "b" }
    XCTAssertEqual(try act(at)["effect"] as? String, "changed")
  }

  func testAClickByRefReadsNeitherChromeNorMenu() throws {
    // Keyboard focus is read around a press by ref (EffectEvidenceTests); the windows above the app layer and the
    // menu walk are not.
    runner.refs.observe(7, size: mac.windows[7]!.frame.size)
    mac.onPress = { [unowned self] _ in mac.chrome.insert(777); mac.openMenuElement = "menu" }
    let r = try act(.ref(runner.refs.ref(for: "ok", window: 7)))
    XCTAssertEqual(r["method_used"] as? String, "ax")
    XCTAssertEqual(r["effect"] as? String, "unknown", "an accessibility press reports its own success")
    XCTAssertNil(r["basis"], "nothing it rests on")
    XCTAssertNil(r["chrome_opened"]); XCTAssertEqual(mac.chromeReads, 0)
    XCTAssertFalse(mac.log.contains("open-menu?"))
  }

  func testAColourRegionIsComparedAsColourAndAGrayOneAsGray() throws {
    // Twelve pixels move 20 levels in one channel: under the grayscale delta of 24, over the colour one of 16.
    let before = [UInt8](repeating: 100, count: Effect.rgbRegionBytes)
    var after = before; for p in 0..<12 { after[p * 3 + 2] = 120 }
    mac.probes = [before, after]
    XCTAssertEqual(try act(at)["effect"] as? String, "changed", "a thin outline's hue shows in the RGB region")
    // The same bytes one short of an RGB region are grayscale to the runner, as a test fake's buffers are.
    mac.probes = [Array(before.dropLast()), Array(after.dropLast())]
    XCTAssertEqual(try act(at)["effect"] as? String, "no_effect")
  }
}

final class SheetRefTests: XCTestCase {
  var mac: FakeMac!
  var runner: Runner<FakeMac>!
  let t0 = Date(timeIntervalSince1970: 2_000_000)

  override func setUp() {
    mac = FakeMac()
    // Window 7 with a sheet attached; the sheet has a window number of its own, 55.
    mac.windows[7] = WindowInfo(id: 7, pid: 200, bundle: "com.example.target", app: "Target", frame: CGRect(x: 100, y: 100, width: 600, height: 400))
    mac.windows[55] = WindowInfo(id: 55, pid: 200, bundle: "com.example.target", app: "Target", frame: CGRect(x: 200, y: 120, width: 400, height: 200))
    mac.windows[8] = WindowInfo(id: 8, pid: 200, bundle: "com.example.target", app: "Target", frame: CGRect(x: 800, y: 100, width: 300, height: 300))
    mac.nodes["done"] = NodeInfo(role: "AXButton", label: "Done", actions: ["AXPress"], frame: CGRect(x: 300, y: 250, width: 60, height: 30))
    mac.elementWindowSets["done"] = [55, 7]
    let leases = LeaseTable()
    runner = Runner(platform: mac, leases: leases, refs: RefTable<String>())
    runner.now = { [unowned self] in self.t0 }
    runner.spawn = { _ in }
    for (id, w) in [("A", UInt32(7)), ("B", 55), ("C", 8)] {
      try! leases.set(Lease(id: id, agent: Agent(name: "clara", colour: "#0a0"), window: w, expires: t0.addingTimeInterval(60)))
    }
  }
  func press(_ e: String, window: UInt32, lease: String) throws -> JSON {
    runner.refs.observe(window, size: mac.windows[window]!.frame.size)
    var a = ActRequest(op: .click, window: window); a.lease = lease
    a.target = .ref(runner.refs.ref(for: e, window: window))
    return try sentChecked(runner, mac, a)
  }
  func code(_ f: () throws -> Any) -> ErrorCode? { do { _ = try f(); return nil } catch { return (error as? ScreenError)?.code } }

  func testASheetsRefIsLiveOnTheSheetsOwnWindowAndOnItsParent() throws {
    XCTAssertEqual(try press("done", window: 55, lease: "B")["method_used"] as? String, "ax", "read on the sheet's own window")
    XCTAssertEqual(try press("done", window: 7, lease: "A")["method_used"] as? String, "ax", "read on the window it is attached to")
    XCTAssertEqual(mac.log.filter { $0 == "perform done AXPress" }.count, 2)
  }

  func testHostLookupOnlyRunsWhenNormalWindowNumbersDoNotMatch() throws {
    _ = try press("done", window: 55, lease: "B")
    _ = try press("done", window: 7, lease: "A")
    XCTAssertEqual(mac.sheetHostReads, 0)
    mac.sheetHostID = 8
    _ = try press("done", window: 8, lease: "C")
    XCTAssertEqual(mac.sheetHostReads, 1)
    mac.sheetHostID = nil
    XCTAssertEqual(code { try self.press("done", window: 8, lease: "C") }, .staleRef)
    XCTAssertEqual(mac.sheetHostReads, 2)
  }

  func testAnElementOfAnUnrelatedWindowIsStillStale() throws {
    XCTAssertEqual(code { try self.press("done", window: 8, lease: "C") }, .staleRef)
    XCTAssertFalse(mac.log.contains("perform done AXPress"))
    // An element that cannot say which window it is in is not refused.
    mac.elementWindowSets["done"] = []
    XCTAssertNoThrow(try press("done", window: 8, lease: "C"))
  }

  /// A platform that only knows one window per element still answers with it.
  func testTheDefaultIsTheElementsOneWindow() {
    final class One: PlatformStub { override func elementWindowID(_ e: String) -> UInt32? { e == "known" ? 7 : nil } }
    XCTAssertEqual(One().elementWindowIDs("known"), [7])
    XCTAssertEqual(One().elementWindowIDs("unknown"), [])
    XCTAssertNil(One().focusedElement(pid: 1), "focus is unknown unless the platform reads it")
  }

  func testAttachedChildDialogRefIsLiveAndDescribableOnHostWindow() throws {
    // Chromium JS alert/confirm/prompt: element reports only its own dialog window ID (99),
    // while its AXApplicationDialog surface is attached inside host window 7's AX tree.
    mac.nodes["ok"] = NodeInfo(role: "AXButton", label: "OK", actions: ["AXPress"], frame: CGRect(x: 320, y: 210, width: 76, height: 36))
    mac.elementWindowSets["ok"] = [99]
    mac.attachedDialogs["ok"] = [7]

    // Press and describe both succeed on host window 7.
    runner.refs.observe(7, size: mac.windows[7]!.frame.size)
    let okRef = runner.refs.ref(for: "ok", window: 7)
    var describeReq = ActRequest(op: .click, window: 7); describeReq.target = .ref(okRef)
    let facts = try runner.describe(describeReq)
    XCTAssertEqual(facts["role"] as? String, "AXButton")
    XCTAssertEqual(facts["label"] as? String, "OK")
    XCTAssertEqual(try press("ok", window: 7, lease: "A")["method_used"] as? String, "ax")
    XCTAssertTrue(mac.log.contains("perform ok AXPress"))

    // Unrelated window 8 must still reject the dialog ref in both act and describe.
    runner.refs.observe(8, size: mac.windows[8]!.frame.size)
    let otherRef = runner.refs.ref(for: "ok", window: 8)
    var badDescribe = ActRequest(op: .click, window: 8); badDescribe.target = .ref(otherRef)
    XCTAssertEqual(code { try self.runner.describe(badDescribe) }, .staleRef)
    XCTAssertEqual(code { try self.press("ok", window: 8, lease: "C") }, .staleRef)
  }

  func testAttachedChildDialogRefRefusesPointerEventsAndPointDescribeStaysStrict() throws {
    mac.windows[99] = WindowInfo(id: 99, pid: 200, bundle: "com.example.target", app: "Target", title: "This page says", frame: CGRect(x: 200, y: 150, width: 320, height: 140))
    mac.nodes["ok"] = NodeInfo(role: "AXButton", label: "OK", actions: ["AXPress"], frame: CGRect(x: 320, y: 210, width: 76, height: 36))
    mac.elementWindowSets["ok"] = [99]
    mac.attachedDialogs["ok"] = [7]
    mac.policyHitOverride = { _, _ in ("ok", ["OK"]) }

    // Point describe must stay strict so an approved point click cannot land on host window 7.
    var pointDescribe = ActRequest(op: .click, window: 7)
    pointDescribe.target = .point(CGPoint(x: 258, y: 128))
    XCTAssertEqual(code { try self.runner.describe(pointDescribe) }, .staleRef)

    // Explicit method=event, double-click, right-click, and foreground on the dialog ref refuse without posting events to host 7.
    try runner.leases.set(Lease(id: "F", agent: Agent(name: "clara", colour: "#0a0"), window: nil, expires: t0.addingTimeInterval(60)))
    runner.refs.observe(7, size: mac.windows[7]!.frame.size)
    let okRef = runner.refs.ref(for: "ok", window: 7)
    for modify: (inout ActRequest) -> Void in [
      { $0.method = .event },
      { $0.count = 2 },
      { $0.button = .right },
      { $0.method = .foreground },
    ] {
      var req = ActRequest(op: .click, window: 7); req.lease = "A"; req.target = .ref(okRef)
      modify(&req)
      XCTAssertThrowsError(try runner.act(req)) { error in
        let e = error as? ScreenError
        XCTAssertEqual(e?.code, .failed)
        XCTAssertEqual(e?.extra["reason"] as? String, "blocked")
        let blocker = e?.extra["blocked_by"] as? JSON
        XCTAssertEqual(blocker?["window"] as? Int, 99)
      }
    }
    XCTAssertTrue(mac.log.filter { $0.hasPrefix("post ") }.isEmpty)

    // If AXPress returns unsupported on an attached dialog control under method=auto, refuse instead of falling back to host pointer events.
    mac.performResults["AXPress"] = .unsupported("not pressable")
    var autoReq = ActRequest(op: .click, window: 7); autoReq.lease = "A"; autoReq.target = .ref(okRef)
    XCTAssertThrowsError(try runner.act(autoReq)) { error in
      let e = error as? ScreenError
      XCTAssertEqual(e?.code, .failed)
      XCTAssertEqual(e?.extra["reason"] as? String, "blocked")
      let blocker = e?.extra["blocked_by"] as? JSON
      XCTAssertEqual(blocker?["window"] as? Int, 99)
    }
    XCTAssertTrue(mac.log.filter { $0.hasPrefix("post ") }.isEmpty)
  }

  func testAttachedChildDialogRefNeverPostsKeysPasteOrRaiseViaSetValueConfirmOrChoose() throws {
    mac.windows[99] = WindowInfo(id: 99, pid: 200, bundle: "com.example.target", app: "Target", title: "This page says", frame: CGRect(x: 200, y: 150, width: 320, height: 180))
    mac.nodes["prompt"] = NodeInfo(role: "AXTextField", label: "Synthetic prompt", value: "", actions: ["AXPress"], frame: CGRect(x: 220, y: 200, width: 280, height: 32))
    mac.values["prompt"] = ""
    mac.elementWindowSets["prompt"] = [99]
    mac.attachedDialogs["prompt"] = [7]
    mac.keyWindow = 7
    mac.focused = "prompt"
    try runner.leases.set(Lease(id: "F", agent: Agent(name: "clara", colour: "#0a0"), window: nil, expires: t0.addingTimeInterval(60)))
    runner.refs.observe(7, size: mac.windows[7]!.frame.size)
    let promptRef = runner.refs.ref(for: "prompt", window: 7)

    func assertBlocked(_ req: ActRequest) {
      XCTAssertThrowsError(try runner.act(req)) { error in
        let e = error as? ScreenError
        XCTAssertEqual(e?.code, .failed)
        XCTAssertEqual(e?.extra["reason"] as? String, "blocked")
        let blocker = e?.extra["blocked_by"] as? JSON
        XCTAssertEqual(blocker?["window"] as? Int, 99)
      }
    }

    // 1. set_value with method=event or foreground refuses up front without raising host 7 or posting keys.
    for method: InputMethod in [.event, .foreground] {
      var req = ActRequest(op: .setValue, window: 7); req.lease = "A"; req.target = .ref(promptRef); req.text = "hello"; req.method = method
      assertBlocked(req)
    }

    // 2. set_value with confirm=true and no AXConfirm refuses before writing any value or sending Return.
    var noConfirm = ActRequest(op: .setValue, window: 7); noConfirm.lease = "A"; noConfirm.target = .ref(promptRef); noConfirm.text = "hello"; noConfirm.confirm = true
    assertBlocked(noConfirm)
    XCTAssertEqual(mac.values["prompt"], "")

    // 3. type with method=ax and confirm=true without AXConfirm refuses before inserting text or sending Return.
    var typeConfirm = ActRequest(op: .type, window: 7); typeConfirm.lease = "A"; typeConfirm.target = .ref(promptRef); typeConfirm.text = "hello"; typeConfirm.method = .ax; typeConfirm.confirm = true
    assertBlocked(typeConfirm)

    // 4. set_value under method=auto when the field ignores the write does not fall back to paste or keyboard events.
    mac.ignoreSetValue = true
    mac.selectionResult = .unsupported("no selection write")
    var ignored = ActRequest(op: .setValue, window: 7); ignored.lease = "A"; ignored.target = .ref(promptRef); ignored.text = "hello"
    XCTAssertThrowsError(try runner.act(ignored))
    mac.ignoreSetValue = false

    // 5. set_value with confirm=true when AXConfirm is listed but returns unsupported does not fall back to Return.
    mac.nodes["prompt"] = NodeInfo(role: "AXTextField", label: "Synthetic prompt", value: "", actions: ["AXPress", "AXConfirm"], frame: CGRect(x: 220, y: 200, width: 280, height: 32))
    mac.performResults["AXConfirm"] = .unsupported("confirm rejected")
    var unsupportedConfirm = ActRequest(op: .setValue, window: 7); unsupportedConfirm.lease = "A"; unsupportedConfirm.target = .ref(promptRef); unsupportedConfirm.text = "hello"; unsupportedConfirm.confirm = true
    assertBlocked(unsupportedConfirm)

    // 6. choose on an attached-dialog combo box never falls back to host typing or pointer clicks.
    mac.nodes["combo"] = NodeInfo(role: "AXComboBox", label: "Choice", value: "", actions: ["AXPress"], frame: CGRect(x: 220, y: 250, width: 200, height: 28))
    mac.values["combo"] = ""
    mac.elementWindowSets["combo"] = [99]
    mac.attachedDialogs["combo"] = [7]
    mac.ignoreSetValue = true
    let comboRef = runner.refs.ref(for: "combo", window: 7)
    var chooseReq = ActRequest(op: .action, window: 7); chooseReq.lease = "A"; chooseReq.target = .ref(comboRef); chooseReq.action = "choose"; chooseReq.text = "Alpha"
    assertBlocked(chooseReq)
    mac.ignoreSetValue = false

    // Assert zero posted events, zero pastes, and zero host raises across every case above.
    XCTAssertTrue(mac.log.filter { $0.hasPrefix("post ") || $0.hasPrefix("paste") || $0.hasPrefix("activate") || $0.hasPrefix("raise") }.isEmpty, "unexpected host input: \(mac.log)")
  }

  func testAttachedDialogFallbackOnlyRunsWhenNormalAndSheetChecksMiss() throws {
    _ = try press("done", window: 55, lease: "B")
    _ = try press("done", window: 7, lease: "A")
    XCTAssertEqual(mac.attachedDialogReads, 0)
    mac.sheetHostID = 8
    _ = try press("done", window: 8, lease: "C")
    XCTAssertEqual(mac.attachedDialogReads, 0)
  }

  func testWindowMatchAttachedDialogMatchesChromiumAsymmetricTreeAndRejectsUnrelated() {
    // Upward parents (Chromium JS dialog): ok -> box -> dialog(AXGroup/AXApplicationDialog, wid 99) -> dialogWin(AXWindow/AXUnknown, wid 99) -> app.
    // Downward children from hostWin(wid 7): hostWin -> rootGroup(wid 7) -> [contentGroup(wid 7), dialog(wid 99)].
    // Second browser window otherWin(wid 8): otherWin -> otherRoot(wid 8).
    let parents: [String: String] = [
      "ok": "box",
      "box": "dialog",
      "dialog": "dialogWin",
      "dialogWin": "app",
      "plainBtn": "otherWin",
      "otherWin": "app",
      "ariaBtn": "ariaDialog",
      "ariaDialog": "webArea",
      "webArea": "contentGroup",
      "contentGroup": "rootGroup",
    ]
    let roles: [String: (String, String)] = [
      "app": ("AXApplication", ""),
      "hostWin": ("AXWindow", "AXStandardWindow"),
      "rootGroup": ("AXGroup", ""),
      "contentGroup": ("AXGroup", ""),
      "webArea": ("AXWebArea", ""),
      "ariaDialog": ("AXGroup", "AXApplicationDialog"),
      "ariaBtn": ("AXButton", ""),
      "dialogWin": ("AXWindow", "AXUnknown"),
      "dialog": ("AXGroup", "AXApplicationDialog"),
      "box": ("AXGroup", ""),
      "ok": ("AXButton", ""),
      "otherWin": ("AXWindow", "AXStandardWindow"),
      "otherRoot": ("AXGroup", ""),
      "plainBtn": ("AXButton", ""),
    ]
    let wids: [String: UInt32] = [
      "hostWin": 7, "rootGroup": 7, "contentGroup": 7, "webArea": 7,
      "dialogWin": 99, "dialog": 99, "box": 99, "ok": 99,
      "otherWin": 8, "otherRoot": 8, "plainBtn": 8,
      "ariaDialog": 99, "ariaBtn": 99,
    ]
    var children: [String: [String]] = [
      "hostWin": ["rootGroup"],
      "rootGroup": ["contentGroup", "dialog"],
      "contentGroup": ["webArea"],
      "webArea": ["ariaDialog"],
      "otherWin": ["otherRoot"],
    ]

    func check(_ el: String, host: String, hostID: UInt32) -> Bool {
      WindowMatch.attachedDialog(
        element: el, hostRoot: host, hostWindowID: hostID,
        parent: { parents[$0] }, role: { roles[$0] }, windowID: { wids[$0] }, children: { children[$0] ?? [] }
      )
    }

    // Button inside Chrome JS dialog and the dialog node itself match hostWin (7).
    XCTAssertTrue(check("ok", host: "hostWin", hostID: 7))
    XCTAssertTrue(check("dialog", host: "hostWin", hostID: 7))

    // Same dialog does NOT match unrelated browser window otherWin (8).
    XCTAssertFalse(check("ok", host: "otherWin", hostID: 8))

    // Ordinary button in another standard window (no dialog ancestor) is rejected.
    XCTAssertFalse(check("plainBtn", host: "hostWin", hostID: 7))

    // ARIA dialog inside an AXWebArea is rejected even if under hostWin.
    XCTAssertFalse(check("ariaBtn", host: "hostWin", hostID: 7))

    // Detached/closed dialog no longer in hostWin's children is rejected.
    children["rootGroup"] = ["contentGroup"]
    XCTAssertFalse(check("ok", host: "hostWin", hostID: 7))

    // Wrapped under a child-window container of the same dialog ID still matches.
    children["rootGroup"] = ["contentGroup", "dialogWin"]
    children["dialogWin"] = ["dialog"]
    XCTAssertTrue(check("ok", host: "hostWin", hostID: 7))
  }
}

/// The least a Platform must have, for checking the protocol's own defaults.
class PlatformStub: Platform {
  typealias Element = String
  func window(_ id: UInt32) -> WindowInfo? { nil }
  func topWindow(at global: CGPoint) -> WindowInfo? { nil }
  func overlapping(_ w: WindowInfo, behind: Bool) -> Set<UInt32> { [] }
  func isLocked() -> Bool { false }
  func isHidden(bundle: String) -> Bool { false }
  func info(_ e: String) -> NodeInfo? { nil }
  func perform(_ e: String, action: String, timeout: TimeInterval) -> AXOutcome { .ok }
  func setValue(_ e: String, _ s: String) -> AXOutcome { .ok }
  func insertText(_ e: String, _ s: String) -> AXOutcome { .ok }
  func setAttribute(_ e: String, _ name: String, _ v: AXAttrValue) -> AXOutcome { .ok }
  func setFocused(_ e: String) -> Bool { true }
  func setSelected(_ e: String) -> Bool { true }
  func value(_ e: String) -> String? { nil }
  func state(_ e: String) -> AXState? { nil }
  func parent(_ e: String) -> String? { nil }
  func children(_ e: String) -> [String] { [] }
  func selectChild(_ child: String, in parent: String) -> AXOutcome { .ok }
  func openMenu(window: WindowInfo) -> String? { nil }
  func pickCandidates(pid: Int32, at global: CGPoint) -> [(element: String, info: NodeInfo, selectable: Bool, focusable: Bool, window: UInt32?)] { [] }
  func post(_ e: InputEvent, pid: Int32, window: WindowInfo, foreground: Bool) {}
  func focusedPid() -> Int32? { nil }
  func systemShortcuts() -> [SystemShortcuts.Entry]? { nil }
  func menuBarOwner() -> Int32? { nil }
  func firstMenuBarItem(pid: Int32) -> (item: String?, answered: Bool) { (nil, true) }
  func element(at global: CGPoint, pid: Int32) -> (element: String?, answered: Bool) { (nil, true) }
  func focusedWindow(pid: Int32) -> UInt32? { nil }
  func activate(pid: Int32) -> Bool { false }
  func raise(window: WindowInfo) -> Bool { false }
  func pointer() -> CGPoint { .zero }
  func warp(_ p: CGPoint) {}
  func effectProbe(window: WindowInfo, around local: CGPoint) -> (thumb: [UInt8], region: [UInt8])? { nil }
  func glide(agent: Agent, window: WindowInfo, to global: CGPoint?, label: String) {}
  func pause(_ seconds: Double) {}
  func triggerMenuShortcut(pid: Int32, combo: Keys.Combo, before press: () throws -> Void) throws -> String? { nil }
  func firstMenuBarItem(appOf item: String) -> (item: String?, answered: Bool) { (nil, true) }
  func pasteText(_ text: String, pid: Int32, before press: () throws -> Void) throws -> String? { nil }
  func elementWindowID(_ e: String) -> UInt32? { nil }
}

final class ExactNameTests: XCTestCase {
  let box = CGRect(x: 0, y: 0, width: 400, height: 300)
  func src() -> FakeAX {
    FakeAX(nodes: [
      "win": (NodeInfo(role: "AXWindow", frame: box), ["save", "saveBox", "cancel", "dup", "dupTab"]),
      "save": (NodeInfo(role: "AXButton", label: "Save", actions: ["AXPress"], frame: box), []),
      "saveBox": (NodeInfo(role: "AXCheckBox", label: "Don’t Save", actions: ["AXPress"], frame: box), []),
      "cancel": (NodeInfo(role: "AXButton", label: "Cancel", actions: ["AXPress"], frame: box), []),
      "dup": (NodeInfo(role: "AXButton", label: "Share", actions: ["AXPress"], frame: box), []),
      "dupTab": (NodeInfo(role: "AXRadioButton", label: "Share", actions: ["AXPress"], frame: box), []),
    ])
  }
  func search(_ name: String, role: String? = nil) -> AXTree.Result {
    AXTree.render(root: "win", source: src(), clip: box, maxBytes: 8192, maxDepth: 40, options: AXTree.Options(role: role, exactName: name)) { $0 }
  }

  func testANameAloneFindsItsElementInAnyRole() {
    XCTAssertEqual(search("Save").uniqueRef, "save", "the whole label, so \"Don’t Save\" is not it")
    XCTAssertEqual(search("Cancel", role: "").uniqueRef, "cancel", "an empty role is no role")
    XCTAssertEqual(search("Don't Save").uniqueRef, "saveBox", "punctuation is folded, and a checkbox is found without naming its role")
    XCTAssertEqual(search("save").refs, 0, "case still counts")
  }

  func testTheSameNameInTwoRolesIsAmbiguousUntilARoleNarrowsIt() {
    let both = search("Share")
    XCTAssertEqual(both.refs, 2); XCTAssertNil(both.uniqueRef)
    XCTAssertEqual(search("Share", role: "button").uniqueRef, "dup")
    XCTAssertEqual(search("Share", role: "AXRadioButton").uniqueRef, "dupTab")
    XCTAssertEqual(search("Share", role: "checkbox").refs, 0, "a role that is given still filters")
  }

  func testMatchesNeedsANameAndHonoursARoleOnlyWhenGiven() {
    let save = NodeInfo(role: "AXButton", label: "Save")
    XCTAssertTrue(AXTree.Options(exactName: "Save").matches(save))
    XCTAssertTrue(AXTree.Options(role: "button", exactName: "Save").matches(save))
    XCTAssertFalse(AXTree.Options(role: "checkbox", exactName: "Save").matches(save))
    XCTAssertFalse(AXTree.Options(exactName: "").matches(save))
    XCTAssertFalse(AXTree.Options(exactName: "Sav").matches(save))
  }
}

final class CompactSkeletonTests: XCTestCase {
  let box = CGRect(x: 0, y: 0, width: 320, height: 400)
  /// A panel like Control Center: controls straight under the root, no containers.
  func panel(_ n: Int) -> FakeAX {
    var nodes: [String: (NodeInfo, [String])] = ["win": (NodeInfo(role: "AXWindow", label: "Control Center", frame: box), (0..<n).map { "c\($0)" })]
    for i in 0..<n {
      nodes["c\(i)"] = (NodeInfo(role: "AXCheckBox", label: i == 0 ? "Wi-Fi" : "Control \(i)", actions: ["AXPress"],
                                 frame: CGRect(x: 10, y: CGFloat(i % 20) * 18, width: 100, height: 16)), [])
    }
    return FakeAX(nodes: nodes)
  }
  func render(_ src: FakeAX, skeleton: Bool = true, max: Int = 16_384) -> AXTree.Result {
    AXTree.render(root: "win", source: src, clip: box, maxBytes: max, maxDepth: 40, options: AXTree.Options(skeleton: skeleton)) { $0 }
  }

  func testASkeletonOfACompactPanelListsItsControls() {
    let res = render(panel(6))
    XCTAssertEqual(res.refs, 6, "each control, with a ref to act on")
    XCTAssertTrue(res.text.contains("\"Wi-Fi\""), res.text)
    XCTAssertEqual(res.text, render(panel(6), skeleton: false).text, "exactly the ordinary read")
    XCTAssertFalse(res.text.contains("win "), "the root's count line is not given a ref first")
    // The byte limit holds for the fallback as for any read.
    let tight = render(panel(60), max: 600)
    XCTAssertLessThanOrEqual(tight.text.utf8.count, 600 + 120); XCTAssertTrue(tight.truncated)
  }

  func testEightyElementsIsCompactAndEightyOneIsNot() {
    XCTAssertEqual(render(panel(AXTree.compactSkeleton)).refs, 80)
    let big = render(panel(AXTree.compactSkeleton + 1))
    XCTAssertEqual(big.refs, 1, "only the root line, with its count")
    XCTAssertTrue(big.text.contains("81"), big.text)
  }

  func testAWindowWithContainersOrNothingInItKeepsItsSkeleton() {
    var src = panel(3)
    src.nodes["win"]!.1.append("bar")
    src.nodes["bar"] = (NodeInfo(role: "AXToolbar", frame: CGRect(x: 0, y: 0, width: 320, height: 40)), ["b"])
    src.nodes["b"] = (NodeInfo(role: "AXButton", label: "Back", actions: ["AXPress"], frame: CGRect(x: 4, y: 4, width: 30, height: 30)), [])
    let res = render(src)
    XCTAssertEqual(res.refs, 2, "the root and its toolbar")
    XCTAssertFalse(res.text.contains("\"Wi-Fi\""))
    // Nothing to list: the root line stays, so the reply still says the window is empty.
    XCTAssertEqual(render(panel(0)).refs, 1)
  }
}

final class CaptureOutPathTests: XCTestCase {
  let home = "/Users/example", temp = "/var/folders/ab/xyz/T/"
  /// Symlinks as macOS has them: /tmp and /var are links into /private.
  func real(_ p: String) -> String {
    for (link, to) in [("/tmp", "/private/tmp"), ("/var", "/private/var")] where p == link || p.hasPrefix(link + "/") {
      return to + p.dropFirst(link.count)
    }
    return p
  }
  func out(_ p: String, real: ((String) -> String)? = nil) -> String? {
    Shot.outPath(p, home: home, temp: temp, real: real ?? self.real)
  }

  func testHomeAndTheTemporaryFoldersAreAllowed() {
    XCTAssertEqual(out("/Users/example/shots/a.jpg"), "/Users/example/shots/a.jpg")
    XCTAssertEqual(out("/Users/example/a.JPEG"), "/Users/example/a.JPEG")
    XCTAssertEqual(out("/tmp/a.jpg"), "/tmp/a.jpg")
    XCTAssertEqual(out("/tmp/run-1/a.jpg"), "/tmp/run-1/a.jpg")
    XCTAssertEqual(out("/var/folders/ab/xyz/T/clara/a.jpg"), "/var/folders/ab/xyz/T/clara/a.jpg")
    // /private/tmp names the same folder; standardizingPath may spell it /tmp.
    XCTAssertTrue(["/tmp/a.jpg", "/private/tmp/a.jpg"].contains(out("/private/tmp/a.jpg") ?? ""))
  }

  func testThePathIsMadeStandardBeforeItIsJudged() {
    XCTAssertEqual(out("/Users/example/shots/../a.jpg"), "/Users/example/a.jpg", "written where the path really names")
    XCTAssertEqual(out("/tmp//x/./a.jpg"), "/tmp/x/a.jpg")
    XCTAssertNil(out("/Users/example/../other/a.jpg"), "dots cannot climb out of the home folder")
    XCTAssertNil(out("/tmp/../etc/a.jpg"))
    XCTAssertNil(out("/Users/example/../../Volumes/Disk/a.jpg"))
  }

  func testAnythingElseIsRefused() {
    XCTAssertNil(out("shots/a.jpg"), "not absolute")
    XCTAssertNil(out("/Users/example/a.png"), "not a JPEG")
    XCTAssertNil(out("/etc/a.jpg")); XCTAssertNil(out("/Users/example2/a.jpg"), "a folder that only starts like home")
    XCTAssertNil(out("/Volumes/External/a.jpg")); XCTAssertNil(out("/var/tmp/a.jpg"))
    XCTAssertNil(out("/tmpx/a.jpg"))
  }

  func testAFolderThatLeadsElsewhereThroughASymlinkIsRefused() {
    // ~/ext and /tmp/ext are links to an external volume; ~/sys one to /etc.
    func linked(_ p: String) -> String {
      for (link, to) in [("/Users/example/ext", "/Volumes/Disk/shots"), ("/tmp/ext", "/Volumes/Disk/tmp"), ("/Users/example/sys", "/etc")]
      where p == link || p.hasPrefix(link + "/") { return to + p.dropFirst(link.count) }
      return real(p)
    }
    XCTAssertNil(out("/Users/example/ext/a.jpg", real: linked), "never an external volume")
    XCTAssertNil(out("/tmp/ext/a.jpg", real: linked))
    XCTAssertNil(out("/Users/example/sys/a.jpg", real: linked))
    XCTAssertEqual(out("/Users/example/ok/a.jpg", real: linked), "/Users/example/ok/a.jpg")
  }

  func testRealPathFollowsLinksThroughTheDeepestFolderThatExists() throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent("clara-screen-out-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: dir.appendingPathComponent("target"), withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: dir) }
    try FileManager.default.createSymbolicLink(atPath: dir.path + "/link", withDestinationPath: dir.path + "/target")
    let base = Shot.realPath(dir.path)
    XCTAssertTrue(base.hasPrefix("/private/var/folders/") || base.hasPrefix("/private/tmp/"), base)
    XCTAssertEqual(Shot.realPath(dir.path + "/link"), base + "/target")
    XCTAssertEqual(Shot.realPath(dir.path + "/link/not/made/yet"), base + "/target/not/made/yet")
    // The real temporary folder passes with the real resolver.
    let p = dir.path + "/link/a.jpg"
    XCTAssertEqual(Shot.outPath(p, home: NSHomeDirectory(), temp: NSTemporaryDirectory()), (p as NSString).standardizingPath)
  }
}
