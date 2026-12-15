import CoreGraphics
import XCTest
@testable import ScreenCore

/// modal dialogs and Open panels are listed, the front window is the one really in front, blocked input
/// names what blocks it, and a menu-bar read spends its bytes on the app's own menus.
final class StackingTests: XCTestCase {
  func testOcclusionUsesOnlyCompleteCoverageAboveTheCapturedWindowOrCrop() {
    let region = CGRect(x: -400, y: 30, width: 300, height: 200)
    func window(_ id: UInt32, _ rect: CGRect) -> WindowInfo {
      WindowInfo(id: id, pid: Int32(id), bundle: "test", app: "Test", frame: rect)
    }
    let target = window(1, region), cover = window(2, region.insetBy(dx: -5, dy: -5))
    let left = window(3, region.offsetBy(dx: -150, dy: 0))
    let right = window(4, region.offsetBy(dx: 150, dy: 0))
    let crop = CGRect(x: -390, y: 40, width: 100, height: 100)
    XCTAssertEqual(Stacking.occludedBy(1, region: region, windows: [cover, target]), [2])
    XCTAssertEqual(Stacking.occludedBy(1, region: region, windows: [left, target, cover]), [])
    XCTAssertEqual(Stacking.occludedBy(1, region: crop, windows: [left, target]), [3])
    XCTAssertEqual(Stacking.occludedBy(1, region: region, windows: [left, right, target]), [3, 4])
    XCTAssertEqual(Stacking.occludedBy(1, region: region, windows: [cover]), [])
    let middle = window(5, region.insetBy(dx: 1, dy: 1))
    XCTAssertEqual(Stacking.occludedBy(1, region: region, windows: [middle, left, target]), [])
    XCTAssertEqual(Stacking.occludedBy(1, region: region, windows: [middle, left, right, target]), [5, 3, 4])
  }

  func testOcclusionExcludesChromeMinimizedAndOffscreenWindows() {
    let target = WindowInfo(id: 1, pid: 1, bundle: "test", app: "Test", frame: display)
    var chrome = target, minimized = target, offscreen = target, dock = target
    chrome.id = 2; chrome.systemChrome = true
    minimized.id = 3; minimized.minimized = true
    offscreen.id = 4; offscreen.onscreen = false
    dock.id = 5; dock.bundle = "com.apple.dock"
    XCTAssertEqual(Stacking.occludedBy(1, region: display, windows: [chrome, minimized, offscreen, dock, target]), [])
  }

  let display = CGRect(x: 0, y: 0, width: 1512, height: 982)
  func app(_ layer: Int, _ frame: CGRect = CGRect(x: 100, y: 100, width: 480, height: 200), onscreen: Bool = true, alpha: Double = 1,
           bundle: String = "com.bambulab.bambu-studio", owner: String = "Bambu Studio") -> Bool {
    Stacking.isAppWindow(layer: layer, onscreen: onscreen, alpha: alpha, frame: frame, bundle: bundle, owner: owner, displays: [display])
  }

  // MARK: 1 and 2: Open panels and modal alerts are app windows

  func testModalDialogsFloatingPanelsAndOpenPanelsAreAppWindows() {
    XCTAssertTrue(app(0), "ordinary windows, as before")
    XCTAssertTrue(app(8), "a modal alert (kCGModalPanelWindowLevel), like Bambu's \"Object with multiple parts\"")
    XCTAssertTrue(app(3), "a floating panel")
    XCTAssertTrue(app(8, bundle: Stacking.openSavePanelBundle, owner: "Open and Save Panel Service"), "an NSOpenPanel from the XPC service")
  }

  func testChromeOverlaysAndInvisibleWindowsAreNot() {
    for layer in [19, 20, 24, 25, 101, 1000, -2147483601] { XCTAssertFalse(app(layer), "layer \(layer) is system chrome or a menu") }
    XCTAssertFalse(app(8, onscreen: false), "a modal window that is not on screen")
    XCTAssertFalse(app(8, alpha: 0), "a transparent one")
    XCTAssertFalse(app(8, CGRect(x: 0, y: 0, width: 30, height: 30)), "a tiny one")
    XCTAssertFalse(app(3, bundle: "com.apple.controlcenter", owner: "Control Centre"))
    XCTAssertFalse(app(3, bundle: "", owner: "Window Server"))
    XCTAssertFalse(app(3, display), "a window over a whole display is an overlay, not a dialog")
  }

  // MARK: system chrome: listed by default, never an app window

  func chrome(_ layer: Int, _ frame: CGRect, bundle: String = "", owner: String = "", title: String = "", onscreen: Bool = true, alpha: Double = 1) -> Bool {
    Stacking.isSystemChrome(layer: layer, onscreen: onscreen, alpha: alpha, frame: frame, bundle: bundle, owner: owner, title: title, displays: [display])
  }
  let dockStrip = CGRect(x: 300, y: 900, width: 900, height: 82)

  func testTheDockMenuBarAndTheirFlyoutsAreSystemChrome() {
    XCTAssertTrue(chrome(20, dockStrip, bundle: "com.apple.dock", owner: "Dock", title: "Dock"))
    XCTAssertTrue(chrome(20, display, bundle: "com.apple.dock", owner: "Dock", title: "Dock"), "the Dock's window spans the display on some systems, and is named")
    XCTAssertTrue(chrome(101, CGRect(x: 700, y: 500, width: 260, height: 380), bundle: "com.apple.dock", owner: "Dock"), "a Dock stack, flyout or menu")
    XCTAssertTrue(chrome(24, CGRect(x: 0, y: 0, width: 1512, height: 30), owner: "Window Server", title: "Menubar"))
    XCTAssertTrue(chrome(25, CGRect(x: 1300, y: 0, width: 30, height: 24), bundle: "com.apple.controlcenter", owner: "Control Centre"), "a status item, 24 points tall")
    XCTAssertTrue(chrome(25, CGRect(x: 1200, y: 0, width: 28, height: 24), bundle: "com.example.menubarapp", owner: "Bartender"), "another app's status item")
    XCTAssertTrue(chrome(101, CGRect(x: 1100, y: 30, width: 320, height: 400), bundle: "com.apple.controlcenter", owner: "Control Centre"))
    XCTAssertTrue(chrome(23, CGRect(x: 1150, y: 40, width: 350, height: 600), bundle: "com.apple.notificationcenterui", owner: "Notification Centre"))
    XCTAssertTrue(chrome(23, CGRect(x: 400, y: 200, width: 700, height: 60), bundle: "com.apple.Spotlight", owner: "Spotlight"))
    XCTAssertTrue(chrome(3, CGRect(x: 400, y: 200, width: 700, height: 400), bundle: "com.apple.Spotlight", owner: "Spotlight"), "chrome drawn at an app layer")
    XCTAssertTrue(chrome(2000, CGRect(x: 400, y: 200, width: 700, height: 400), bundle: "com.apple.dock", owner: "Dock"), "a known system process at any layer")
  }

  func testInvisibleDegenerateDesktopAndOverlaySurfacesAreNot() {
    let dock = { (f: CGRect, on: Bool, a: Double) in self.chrome(20, f, bundle: "com.apple.dock", owner: "Dock", title: "Dock", onscreen: on, alpha: a) }
    XCTAssertTrue(dock(display, false, 1), "auto-hidden Dock stays listed because its AX tree is still live")
    XCTAssertFalse(chrome(101, CGRect(x: 700, y: 500, width: 260, height: 380), bundle: "com.apple.dock", owner: "Dock", onscreen: false), "an off-screen Dock flyout is not listed")
    XCTAssertFalse(chrome(23, display, bundle: "com.apple.notificationcenterui", owner: "Notification Center", title: "Notification Center", onscreen: false), "off-screen Notification Center is not listed")
    XCTAssertFalse(dock(dockStrip, true, 0), "transparent")
    XCTAssertFalse(dock(CGRect(x: 0, y: 0, width: 15, height: 200), true, 1), "narrower than 16")
    XCTAssertFalse(dock(CGRect(x: 0, y: 0, width: 200, height: 15), true, 1), "shorter than 16")
    XCTAssertTrue(dock(CGRect(x: 0, y: 0, width: 16, height: 16), true, 1))
    XCTAssertFalse(chrome(-2147483624, display, bundle: "com.apple.WindowManager", owner: "WindowManager", title: "Wallpaper"), "the wallpaper")
    XCTAssertFalse(chrome(-2147483626, display, owner: "Window Server", title: "Display 1 Backstop"))
    XCTAssertFalse(chrome(-2147483603, display, bundle: "com.apple.finder", owner: "Finder"), "the desktop's icons")
    XCTAssertFalse(chrome(-2147483601, CGRect(x: 185, y: 38, width: 180, height: 180), bundle: "com.apple.notificationcenterui", owner: "Notification Center", title: "Forecast"), "a desktop widget")
    XCTAssertFalse(chrome(20, display, bundle: "com.apple.dock", owner: "Dock"), "a title-less surface over a whole display: the desktop picture")
    XCTAssertFalse(chrome(23, display, bundle: "com.apple.notificationcenterui", owner: "Notification Centre"), "Notification Center's transparent catch-all")
    XCTAssertFalse(chrome(1000, CGRect(x: 0, y: 0, width: 400, height: 300), bundle: "com.example.overlay", owner: "Overlay"), "another app's overlay above the menus")
    XCTAssertFalse(chrome(2147483630, CGRect(x: 0, y: 0, width: 32, height: 32), owner: "Window Server", title: "Cursor"))
    XCTAssertFalse(chrome(3, CGRect(x: 10, y: 10, width: 30, height: 30), bundle: "com.example.app", owner: "App"), "an app's own tiny floating panel is not the system's")
  }

  func testAnAppWindowIsNeverSystemChromeAndChromeIsNeverAnAppWindow() {
    let f = CGRect(x: 100, y: 100, width: 480, height: 200)
    for layer in [0, 3, 8] { XCTAssertFalse(chrome(layer, f, bundle: "com.bambulab.bambu-studio", owner: "Bambu Studio", title: "Untitled")) }
    XCTAssertFalse(chrome(8, f, bundle: Stacking.openSavePanelBundle, owner: "Open and Save Panel Service"))
    // With system_chrome off, the filter is the app-only one, which lets none of these through.
    XCTAssertFalse(app(20, dockStrip, bundle: "com.apple.dock", owner: "Dock"))
    XCTAssertFalse(app(24, CGRect(x: 0, y: 0, width: 1512, height: 30), bundle: "", owner: "Window Server"))
    XCTAssertFalse(app(3, CGRect(x: 400, y: 200, width: 700, height: 400), bundle: "com.apple.Spotlight", owner: "Spotlight"))
    XCTAssertFalse(app(101, CGRect(x: 700, y: 500, width: 260, height: 380), bundle: "com.apple.dock", owner: "Dock"))
  }

  func testSystemChromeNeverCoversOrBecomesTheFrontWindow() {
    let menuBar = Stacking.Listed(id: 1, pid: 90, frame: CGRect(x: 0, y: 0, width: 1512, height: 30), chrome: true)
    let dock = Stacking.Listed(id: 2, pid: 91, frame: display, chrome: true)   // spans the display, over every window
    let untitled = Stacking.Listed(id: 57693, pid: 18016, frame: CGRect(x: 0, y: 0, width: 1512, height: 982))
    let behind = Stacking.Listed(id: 30975, pid: 71863, frame: CGRect(x: 100, y: 100, width: 800, height: 600))
    XCTAssertEqual(Stacking.frontWindow([menuBar, dock, untitled, behind], frontPid: 18016), 57693, "the Dock and menu bar over it do not cover it")
    XCTAssertEqual(Stacking.frontWindow([untitled, behind], frontPid: 18016), 57693, "the same answer as without them")
    XCTAssertNil(Stacking.frontWindow([menuBar, dock, untitled, behind], frontPid: 91), "the Dock is nobody's front window")
    XCTAssertNil(Stacking.frontWindow([dock, untitled, behind], frontPid: 71863), "a covered window stays covered, by the app window")
    // An Open panel still wins over its app, with chrome listed above it.
    let panel = Stacking.Listed(id: 60001, pid: 4242, frame: CGRect(x: 300, y: 200, width: 800, height: 500), panel: true)
    XCTAssertEqual(Stacking.frontWindow([dock, panel, untitled], frontPid: 18016), 60001)
  }

  func testSystemChromeIsNeverNamedAsWhatBlockedAnInput() {
    let target = WindowInfo(id: 7, pid: 200, bundle: "com.example.target", app: "Target", frame: CGRect(x: 100, y: 100, width: 600, height: 400))
    let dock = Blocker(window: WindowInfo(id: 2, pid: 91, bundle: "com.apple.dock", app: "Dock", title: "Dock", frame: display, systemChrome: true), modal: true)
    let dialog = Blocker(window: WindowInfo(id: 8, pid: 200, bundle: "com.example.target", app: "Target", title: "Save?", frame: CGRect(x: 200, y: 200, width: 300, height: 120)), modal: true)
    XCTAssertNil(Blocker.pick(before: [dock], after: [dock], target: target, effect: .noEffect, input: .pointer(CGPoint(x: 150, y: 150))))
    XCTAssertNil(Blocker.pick(before: [dock], after: [dock], target: target, effect: .noEffect, input: .keyboard(keyWindow: 2, keyboardPid: 91)))
    XCTAssertEqual(Blocker.pick(before: [dock, dialog], after: [dock, dialog], target: target, effect: .noEffect, input: .pointer(nil)), dialog)
    XCTAssertNil(Blocker.holdingKeys([dock], keyWindow: 2))
    XCTAssertEqual(Blocker.holdingKeys([dock, dialog], keyWindow: 8), dialog)
  }

  func testSystemChromeIsOnUnlessTurnedOff() throws {
    XCTAssertTrue(try Request(["op": "windows"]).systemChrome())
    XCTAssertFalse(try Request(["op": "windows", "system_chrome": false]).systemChrome())
    XCTAssertThrowsError(try Request(["system_chrome": "yes"]).systemChrome()) { XCTAssertEqual(($0 as? ScreenError)?.code, .badRequest) }
    XCTAssertTrue(try ActRequest.parse(Request(["act": "click", "window": 5, "target": ["ref": "e1"]])).systemChrome)
    XCTAssertFalse(try ActRequest.parse(Request(["act": "click", "window": 5, "target": ["ref": "e1"], "system_chrome": false])).systemChrome)
    XCTAssertFalse(WindowInfo(id: 1, pid: 1, bundle: "", app: "", frame: .zero).systemChrome, "a window is an app's unless said otherwise")
  }

  // MARK: 4: the front window

  func testTheWindowServerSettlesWhichAppIsInFront() {
    // Clara (a Safari web app) in front: its AX read fails, and a stale answer names Bambu Studio.
    XCTAssertEqual(Stacking.frontPid(ax: nil, workspace: 27776, topWindowPid: 27776), 27776)
    XCTAssertEqual(Stacking.frontPid(ax: 18016, workspace: 27776, topWindowPid: 27776), 27776, "the claim owning the front window wins")
    // A background click ordered the target's window front without activating it: the user's app is still in front.
    XCTAssertEqual(Stacking.frontPid(ax: 100, workspace: 100, topWindowPid: 200), 100)
    XCTAssertEqual(Stacking.frontPid(ax: nil, workspace: 100, topWindowPid: nil), 100)
    XCTAssertNil(Stacking.frontPid(ax: nil, workspace: nil, topWindowPid: 200))
  }

  func testACoveredWindowIsNeverFront() {
    let clara = Stacking.Listed(id: 46334, pid: 27776, frame: CGRect(x: 0, y: 30, width: 1840, height: 1459))
    let untitled = Stacking.Listed(id: 57693, pid: 18016, frame: CGRect(x: 200, y: 200, width: 1200, height: 800))
    let other = Stacking.Listed(id: 30975, pid: 71863, frame: CGRect(x: 0, y: 0, width: 1895, height: 1199))   // a second Bambu process
    XCTAssertNil(Stacking.frontWindow([clara, untitled, other], frontPid: 18016), "Clara covers it, whatever the focus read says")
    XCTAssertEqual(Stacking.frontWindow([clara, untitled, other], frontPid: 27776), 46334)
    XCTAssertEqual(Stacking.frontWindow([untitled, other], frontPid: 18016), 57693)
    XCTAssertEqual(Stacking.frontWindow([other, untitled], frontPid: 71863), 30975, "by pid: the same bundle in another process is not the front app")
    let aside = Stacking.Listed(id: 9, pid: 5, frame: CGRect(x: 1500, y: 0, width: 100, height: 100))
    XCTAssertEqual(Stacking.frontWindow([aside, untitled], frontPid: 18016), 57693, "a window in front that does not overlap it does not cover it")
  }

  func testAModalOrOpenPanelOnTopIsTheFrontWindow() {
    let untitled = Stacking.Listed(id: 57693, pid: 18016, frame: CGRect(x: 200, y: 200, width: 1200, height: 800))
    let alert = Stacking.Listed(id: 57729, pid: 18016, frame: CGRect(x: 500, y: 400, width: 420, height: 180))
    XCTAssertEqual(Stacking.frontWindow([alert, untitled], frontPid: 18016), 57729)
    let panel = Stacking.Listed(id: 57773, pid: 30442, frame: CGRect(x: 300, y: 150, width: 900, height: 600), panel: true)
    XCTAssertEqual(Stacking.frontWindow([panel, untitled], frontPid: 18016), 57773, "the panel's pid is AppKit's service, not Bambu's")
    XCTAssertNil(Stacking.frontWindow([panel, untitled], frontPid: nil))
  }

  /// Review repro PANEL_ON_OTHER_DISPLAY: an uncovered panel on a second display while another app is active.
  func testAnUncoveredPanelElsewhereIsNotFrontWhileAnotherAppIsActive() {
    let panel = Stacking.Listed(id: 57773, pid: 30442, frame: CGRect(x: 1700, y: 150, width: 900, height: 600), panel: true)   // display 2
    let clara = Stacking.Listed(id: 46334, pid: 27776, frame: CGRect(x: 0, y: 30, width: 1500, height: 900))                  // display 1
    let untitled = Stacking.Listed(id: 57693, pid: 18016, frame: CGRect(x: 1650, y: 100, width: 1200, height: 800))
    XCTAssertEqual(Stacking.frontWindow([panel, clara, untitled], frontPid: 27776), 46334, "Clara is active; the panel is not front")
  }

  // MARK: 3: what blocks input

  let target = WindowInfo(id: 57693, pid: 18016, bundle: "com.bambulab.bambu-studio", app: "Bambu Studio", title: "Untitled",
                          frame: CGRect(x: 200, y: 200, width: 1200, height: 800))
  func blocker(_ id: UInt32, _ title: String, modal: Bool, frame: CGRect = CGRect(x: 500, y: 400, width: 420, height: 180)) -> Blocker {
    Blocker(window: WindowInfo(id: id, pid: 18016, bundle: "com.bambulab.bambu-studio", app: "Bambu Studio", title: title, frame: frame), modal: modal)
  }

  func testAModalThatWasAlreadyThereIsNamed() {
    let update = blocker(57729, "New version of Bambu Studio", modal: true)
    for effect: Effect? in [.noEffect, .unknown, .changed, nil] {
      for input: Blocker.Input in [.pointer(CGPoint(x: 10, y: 10)), .pointer(nil), .keyboard(keyWindow: 57693, keyboardPid: 18016)] {
        XCTAssertEqual(Blocker.pick(before: [update], after: [update], target: target, effect: effect, input: input), update)
      }
    }
    XCTAssertEqual(update.json["window"] as? Int, 57729)
    XCTAssertEqual(update.json["title"] as? String, "New version of Bambu Studio")
    XCTAssertEqual(update.json["app"] as? String, "Bambu Studio")
    XCTAssertEqual(update.phrase, "window 57729 \"New version of Bambu Studio\" (Bambu Studio)")
  }

  func testAWindowTheInputOpenedOrClosedIsNotBlamed() {
    let panel = blocker(57773, "Open", modal: true)
    XCTAssertNil(Blocker.pick(before: [], after: [panel], target: target, effect: .unknown, input: .pointer(nil)), "clicking Open… opened it")
    XCTAssertNil(Blocker.pick(before: [panel], after: [], target: target, effect: .changed, input: .pointer(nil)), "the click closed it")
  }

  /// Review repro PALETTE_WITH_CORRECT_KEY_WINDOW: keys to the key target window are never blamed on a palette.
  func testAPaletteIsNeverBlamedForKeysWhileTheTargetIsKey() {
    let tools = blocker(8, "Tools", modal: false)
    XCTAssertNil(Blocker.pick(before: [tools], after: [tools], target: target, effect: .unknown, input: .keyboard(keyWindow: 57693, keyboardPid: 18016)))
    XCTAssertNil(Blocker.pick(before: [tools], after: [tools], target: target, effect: .unknown, input: .keyboard(keyWindow: nil, keyboardPid: 18016)))
    XCTAssertEqual(Blocker.pick(before: [tools], after: [tools], target: target, effect: .unknown, input: .keyboard(keyWindow: 8, keyboardPid: 18016)),
                   tools, "it owns the keyboard, so the keys went there")
    XCTAssertNil(Blocker.pick(before: [tools], after: [tools], target: target, effect: .changed, input: .keyboard(keyWindow: 8, keyboardPid: 18016)))
  }

  func testAPaletteIsBlamedForAPointerEventOnlyAtItsPointWithNoEffect() {
    let tools = blocker(8, "Tools", modal: false)   // x 500...920, y 400...580, over the target
    let inside = CGPoint(x: 600, y: 450), outside = CGPoint(x: 300, y: 300)
    XCTAssertEqual(Blocker.pick(before: [tools], after: [tools], target: target, effect: .noEffect, input: .pointer(inside)), tools)
    XCTAssertNil(Blocker.pick(before: [tools], after: [tools], target: target, effect: .noEffect, input: .pointer(outside)), "overlapping the window is not enough")
    XCTAssertNil(Blocker.pick(before: [tools], after: [tools], target: target, effect: .unknown, input: .pointer(inside)))
    XCTAssertNil(Blocker.pick(before: [tools], after: [tools], target: target, effect: .noEffect, input: .pointer(nil)), "an accessibility press goes past it")
  }

  func testAnOpenPanelIsBlamedOnlyWhereTheInputWent() {
    let panel = Blocker(window: WindowInfo(id: 57773, pid: 30442, bundle: Stacking.openSavePanelBundle, app: "Open and Save Panel Service", title: "Open",
                                           frame: CGRect(x: 300, y: 150, width: 600, height: 400)), modal: false)
    let keys = { (pid: Int32?) in Blocker.pick(before: [panel], after: [panel], target: self.target, effect: .unknown, input: .keyboard(keyWindow: 57693, keyboardPid: pid)) }
    XCTAssertEqual(keys(30442), panel, "the panel's process holds the keyboard")
    XCTAssertNil(keys(18016)); XCTAssertNil(keys(nil))
    XCTAssertEqual(Blocker.pick(before: [panel], after: [panel], target: target, effect: .noEffect, input: .pointer(CGPoint(x: 400, y: 200))), panel)
    XCTAssertNil(Blocker.pick(before: [panel], after: [panel], target: target, effect: .noEffect, input: .pointer(CGPoint(x: 1000, y: 800))), "beside the panel")
  }

  func testTheBlockerHoldingTheKeyboard() {
    let sibling = blocker(57700, "Preferences", modal: false), alert = blocker(57729, "Alert", modal: true)
    // The window the app names as its key window is the one that holds the keys, whatever else stands in front.
    XCTAssertEqual(Blocker.holdingKeys([sibling, alert], keyWindow: 57729), alert, "the alert has the keyboard")
    XCTAssertEqual(Blocker.holdingKeys([sibling, alert], keyWindow: 57700), sibling, "past an alert that only stands in front")
    XCTAssertEqual(Blocker.holdingKeys([alert, sibling], keyWindow: 57700), sibling, "in either order")
    XCTAssertNil(Blocker.holdingKeys([sibling, alert], keyWindow: 1), "the keyboard is in a window that is not in front, so the alert does not have it")
    // Only where none is named is the modal window in front taken for it.
    XCTAssertEqual(Blocker.holdingKeys([sibling, alert], keyWindow: nil), alert)
    XCTAssertNil(Blocker.holdingKeys([sibling], keyWindow: nil))
    XCTAssertEqual(Blocker.holdingKeys([sibling], keyWindow: 57700), sibling)
    XCTAssertNil(Blocker.holdingKeys([sibling], keyWindow: 1))
  }

  func testAPanelThatKeptTheKeyboardThroughARaiseCountsAsADialog() {
    let panel = Blocker(window: WindowInfo(id: 57773, pid: 30442, bundle: Stacking.openSavePanelBundle, app: "Open and Save Panel Service", title: "Open",
                                           frame: CGRect(x: 300, y: 150, width: 600, height: 400)), modal: false)
    XCTAssertEqual(panel.keptThroughRaise, Blocker(window: panel.window, modal: true))
    // A window of the app is what its mark says: a second window may give the keyboard up the next time.
    let sibling = blocker(57700, "Preferences", modal: false), alert = blocker(57729, "Alert", modal: true)
    XCTAssertEqual(sibling.keptThroughRaise, sibling)
    XCTAssertEqual(alert.keptThroughRaise, alert)
  }

  func testTheDialogOfTheAppThatStandsInFrontOfAWindow() {
    let sibling = blocker(57700, "Preferences", modal: false), alert = blocker(57729, "Alert", modal: true), earlier = blocker(57730, "Save?", modal: true)
    let dock = Blocker(window: WindowInfo(id: 2, pid: 91, bundle: "com.apple.dock", app: "Dock", title: "Dock", frame: display, systemChrome: true), modal: true)
    XCTAssertEqual(Blocker.dialog([dock, sibling, alert, earlier]), alert, "the frontmost modal window of the app, past one that only has the keyboard")
    XCTAssertNil(Blocker.dialog([sibling]), "another document in front is no dialog: the command goes through once this window is brought forward")
    XCTAssertNil(Blocker.dialog([dock]), "system chrome is nobody's dialog")
    XCTAssertNil(Blocker.dialog([]))
  }

  // MARK: 5: the Apple menu in a menu-bar read

  func menuBar(recent: Int = 40) -> FakeAX {
    var nodes: [String: (NodeInfo, [String])] = [
      "bar": (NodeInfo(role: "AXMenuBar", frame: .zero), ["apple", "app", "file", "edit", "view", "window"]),
      "apple": (NodeInfo(role: "AXMenuBarItem", label: "Apple", actions: ["AXPress"], frame: .zero), ["appleMenu"]),
      "appleMenu": (NodeInfo(role: "AXMenu", frame: .zero), ["about", "recentItem"]),
      "about": (NodeInfo(role: "AXMenuItem", label: "About This Mac", actions: ["AXPress"], frame: .zero), []),
      "recentItem": (NodeInfo(role: "AXMenuItem", label: "Recent Items", actions: ["AXPress"], frame: .zero), ["recentMenu"]),
      "recentMenu": (NodeInfo(role: "AXMenu", frame: .zero), (0..<recent).map { "r\($0)" }),
    ]
    for i in 0..<recent {
      nodes["r\(i)"] = (NodeInfo(role: "AXMenuItem", label: "Some long recently opened document name number \(i).3mf", actions: ["AXPress"], frame: .zero), [])
    }
    for (bar, items) in [("app", ["Preferences…", "Quit Bambu Studio"]), ("file", ["Import", "Export", "Save Project"]),
                         ("edit", ["Undo", "Redo", "Select All"]), ("view", ["Top", "Bottom"]), ("window", ["Minimize", "Zoom"])] {
      let label = bar == "app" ? "Bambu Studio" : bar.capitalized
      nodes[bar] = (NodeInfo(role: "AXMenuBarItem", label: label, actions: ["AXPress"], frame: .zero), [bar + "Menu"])
      nodes[bar + "Menu"] = (NodeInfo(role: "AXMenu", frame: .zero), items.map { bar + ":" + $0 })
      for item in items { nodes[bar + ":" + item] = (NodeInfo(role: "AXMenuItem", label: item, actions: ["AXPress"], frame: .zero), []) }
    }
    return FakeAX(nodes: nodes)
  }
  func render<S: AXSource>(_ src: S, root: String = "bar", max: Int = 2048, _ options: AXTree.Options) -> AXTree.Result where S.Element == String {
    let refs = RefTable<String>()
    return AXTree.render(root: root, source: src, clip: nil, maxBytes: max, maxDepth: 40, options: options) { refs.ref(for: $0, window: 1) }
  }
  /// A menu bar that remembers which elements a read asked for their children: what it went into.
  final class Asked: AXSource {
    let bar: FakeAX
    var into: [String] = []
    init(_ bar: FakeAX) { self.bar = bar }
    func info(_ e: String) -> NodeInfo { bar.info(e) }
    func children(_ e: String) -> [String] { into.append(e); return bar.children(e) }
  }
  /// What is in the Apple menu of `menuBar`, by element and by a word of each line it would list.
  let inApple = (elements: ["apple", "appleMenu", "recentItem", "recentMenu"], words: ["About This Mac", "Recent Items", ".3mf"])

  func testAMenuBarReadListsTheAppleMenuWithoutItsItems() {
    let before = render(menuBar(), AXTree.Options(allowZeroFrame: true))
    XCTAssertTrue(before.truncated, "uncollapsed, Recent Items fills the read")
    XCTAssertFalse(before.text.contains("\"Select All\""), before.text)

    let r = render(menuBar(), AXTree.Options(allowZeroFrame: true, collapseAppleMenu: true))
    XCTAssertFalse(r.truncated, r.text)
    XCTAssertTrue(r.text.contains("AXMenuBarItem \"Apple\""), "the Apple menu keeps its line and ref")
    XCTAssertTrue(r.text.contains("  … Apple menu not expanded; read it with ref e1\n"), r.text)
    XCTAssertFalse(r.text.contains("or a query"), "a query does not reach inside it, so the line does not offer one")
    XCTAssertFalse(r.text.contains("Recent Items") || r.text.contains("About This Mac"), r.text)
    for item in ["Import", "Select All", "Top", "Zoom", "Quit Bambu Studio"] { XCTAssertTrue(r.text.contains("\"\(item)\""), item) }
  }

  func testASearchOfAMenuBarStaysOutOfTheAppleMenuAndSaysSo() {
    let note = "… the Apple menu was not searched; read it with ref e1\n"
    // Words that stand only in the Apple menu find nothing, and the read says where it did not look.
    for query in ["recent", "document name", "About This Mac"] {
      let src = Asked(menuBar())
      let r = render(src, AXTree.Options(allowZeroFrame: true, query: query, collapseAppleMenu: true))
      XCTAssertEqual(r.text, note, query)
      XCTAssertEqual(r.refs, 0, query)
      XCTAssertEqual(src.into.filter(inApple.elements.contains), [], "\(query): nothing in the Apple menu was asked for what is under it")
    }
    // A role search lists every item of the app's menus and none of the Apple menu's.
    let src = Asked(menuBar())
    let byRole = render(src, max: 8192, AXTree.Options(allowZeroFrame: true, role: "menuitem", collapseAppleMenu: true))
    XCTAssertEqual(byRole.refs, 12, byRole.text)
    XCTAssertTrue(byRole.text.hasSuffix(note), byRole.text)
    for word in inApple.words { XCTAssertFalse(byRole.text.contains(word), word) }
    XCTAssertEqual(src.into.filter(inApple.elements.contains), [])
    // The Apple menu's own line is a match like any other item of the bar, and the note names the same ref.
    let itself = render(menuBar(), AXTree.Options(allowZeroFrame: true, query: "apple", collapseAppleMenu: true))
    XCTAssertEqual(itself.text, "e1 AXMenuBarItem \"Apple\" press\n" + note)
    // A search that finds its words in the app's menus still says what it left out.
    let found = render(menuBar(), AXTree.Options(allowZeroFrame: true, query: "export", collapseAppleMenu: true))
    XCTAssertEqual(found.text, "e2 AXMenuItem \"Export\" press\n" + note)
    // A read that is not of a menu bar has no Apple menu to pass by, and says nothing of one.
    let plain = render(menuBar(), AXTree.Options(allowZeroFrame: true, query: "export"))
    XCTAssertFalse(plain.text.contains("Apple menu"), plain.text)
  }

  func testOnlyAReadThatStartsInTheAppleMenuGoesIntoIt() {
    // By the ref of the menu itself: a listing, and a search.
    let byRef = render(menuBar(recent: 3), root: "apple", AXTree.Options(allowZeroFrame: true, includeRoot: true, collapseAppleMenu: true))
    XCTAssertTrue(byRef.text.contains("\"About This Mac\""), byRef.text)
    XCTAssertTrue(byRef.text.contains("number 2.3mf"), byRef.text)
    XCTAssertFalse(byRef.text.contains("Apple menu not expanded"), byRef.text)
    let searched = render(menuBar(recent: 3), root: "apple", AXTree.Options(allowZeroFrame: true, query: "recent", includeRoot: true, collapseAppleMenu: true))
    XCTAssertTrue(searched.text.contains("\"Recent Items\""), searched.text)
    XCTAssertFalse(searched.text.contains("not searched"), searched.text)
    // By the ref of something in it.
    let inside = render(menuBar(recent: 3), root: "recentItem", AXTree.Options(allowZeroFrame: true, includeRoot: true, collapseAppleMenu: true))
    XCTAssertTrue(inside.text.contains("number 0.3mf") && inside.text.contains("number 2.3mf"), inside.text)
  }

  func testACountOfAMenuBarStaysOutOfTheAppleMenuToo() {
    // A skeleton counts what an ordinary read would list. With the Apple menu counted this bar holds more than a
    // compact panel does, and its skeleton was one line with that count.
    let src = Asked(menuBar(recent: 100))
    let r = render(src, max: 8192, AXTree.Options(allowZeroFrame: true, skeleton: true, collapseAppleMenu: true))
    XCTAssertEqual(src.into.filter(inApple.elements.contains), [], "nothing in the Apple menu was asked for what is under it")
    XCTAssertTrue(r.text.contains("… Apple menu not expanded; read it with ref "), "few enough to list, so it is listed as an ordinary read: \(r.text)")
    for word in inApple.words { XCTAssertFalse(r.text.contains(word), word) }
    // Asked for by its ref, it is counted like anything else.
    let own = Asked(menuBar(recent: 100))
    _ = render(own, root: "apple", max: 8192, AXTree.Options(allowZeroFrame: true, includeRoot: true, skeleton: true, collapseAppleMenu: true))
    XCTAssertTrue(own.into.contains("recentMenu"), "\(own.into)")
  }

  // MARK: 6: the Apple menu by where it stands

  /// `menuBar` on a Mac that titles its Apple menu otherwise. The menu stands first all the same, and nothing in the
  /// bar is titled "Apple".
  func retitledBar(_ title: String = "Orchard", recent: Int = 40) -> FakeAX {
    var bar = menuBar(recent: recent)
    bar.nodes["apple"]!.0.label = title
    return bar
  }

  func testTheFirstItemOfAMenuBarIsKeptShutWhateverItsTitle() {
    let src = Asked(retitledBar())
    let r = render(src, AXTree.Options(allowZeroFrame: true, collapseAppleMenu: true))
    XCTAssertFalse(r.truncated, r.text)
    XCTAssertTrue(r.text.hasPrefix("e1 AXMenuBarItem \"Orchard\" press\n  … Apple menu not expanded; read it with ref e1\n"), r.text)
    XCTAssertEqual(r.appleMenu, "e1", "the read names the item it kept shut")
    for word in inApple.words { XCTAssertFalse(r.text.contains(word), word) }
    XCTAssertEqual(src.into.filter(inApple.elements.contains), [], "nothing in it was asked for what is under it")
    // The second item is the app's own menu: it and the menus after it are read as they were.
    for item in ["Preferences…", "Import", "Select All", "Top", "Zoom"] { XCTAssertTrue(r.text.contains("\"\(item)\""), item) }
    XCTAssertEqual(r.text.components(separatedBy: "Apple menu not expanded").count, 2, "one item is kept shut: \(r.text)")
    // A bar whose Apple menu has its usual title names it the same way.
    XCTAssertEqual(render(menuBar(), AXTree.Options(allowZeroFrame: true, collapseAppleMenu: true)).appleMenu, "e1")

    // An item with no title at all is kept shut by where it stands.
    let untitled = Asked(retitledBar(""))
    let bare = render(untitled, AXTree.Options(allowZeroFrame: true, collapseAppleMenu: true))
    for word in inApple.words { XCTAssertFalse(bare.text.contains(word), word) }
    XCTAssertEqual(untitled.into.filter(inApple.elements.contains), [])
    XCTAssertTrue(bare.text.contains("\"Preferences…\""), bare.text)

    // A menu titled "Apple" further along is kept shut as it was: the title still counts.
    var both = retitledBar()
    both.nodes["view"]!.0.label = "Apple"
    let two = render(both, AXTree.Options(allowZeroFrame: true, collapseAppleMenu: true))
    XCTAssertFalse(two.text.contains("\"Top\"") || two.text.contains("\"Bottom\""), two.text)
    XCTAssertEqual(two.text.components(separatedBy: "Apple menu not expanded").count, 3, two.text)
    XCTAssertEqual(two.appleMenu, "e1", "the one that stands first is the one named")

    // A read that is not of a menu bar keeps nothing shut, by title or by place.
    let plain = render(retitledBar(recent: 3), AXTree.Options(allowZeroFrame: true))
    XCTAssertTrue(plain.text.contains("\"About This Mac\""), plain.text)
    XCTAssertNil(plain.appleMenu)
  }

  func testASearchAndACountPassTheFirstItemByWhateverItsTitle() {
    let note = "… the Apple menu was not searched; read it with ref e1\n"
    // Words that stand only in the first menu find nothing, and the read says where it did not look.
    for query in ["recent", "document name", "About This Mac"] {
      let src = Asked(retitledBar())
      let r = render(src, AXTree.Options(allowZeroFrame: true, query: query, collapseAppleMenu: true))
      XCTAssertEqual(r.text, note, query)
      XCTAssertEqual(r.refs, 0, query)
      XCTAssertEqual(r.appleMenu, "e1", query)
      XCTAssertEqual(src.into.filter(inApple.elements.contains), [], "\(query): nothing in the first menu was asked for what is under it")
    }
    let src = Asked(retitledBar())
    let byRole = render(src, max: 8192, AXTree.Options(allowZeroFrame: true, role: "menuitem", collapseAppleMenu: true))
    XCTAssertEqual(byRole.refs, 12, byRole.text)
    XCTAssertTrue(byRole.text.hasSuffix(note), byRole.text)
    for word in inApple.words { XCTAssertFalse(byRole.text.contains(word), word) }
    XCTAssertEqual(src.into.filter(inApple.elements.contains), [])
    // Its own line is a match like any other item of the bar, and the note names the same ref.
    let itself = render(retitledBar(), AXTree.Options(allowZeroFrame: true, query: "orchard", collapseAppleMenu: true))
    XCTAssertEqual(itself.text, "e1 AXMenuBarItem \"Orchard\" press\n" + note)
    // A skeleton counts what an ordinary read would list, and goes no further into the first menu than that does.
    let counted = Asked(retitledBar(recent: 100))
    let skeleton = render(counted, max: 8192, AXTree.Options(allowZeroFrame: true, skeleton: true, collapseAppleMenu: true))
    XCTAssertEqual(counted.into.filter(inApple.elements.contains), [], "nothing in the first menu was asked for what is under it")
    XCTAssertTrue(skeleton.text.contains("… Apple menu not expanded; read it with ref "), skeleton.text)
    for word in inApple.words { XCTAssertFalse(skeleton.text.contains(word), word) }
  }

  func testOnlyTheMenuBarAReadStartsAtHasAnAppleMenuByPlace() {
    // A read by the ref of the app's own menu starts below the bar: what stands first under it is no Apple menu.
    let byRef = render(retitledBar(), root: "app", AXTree.Options(allowZeroFrame: true, includeRoot: true, collapseAppleMenu: true))
    XCTAssertTrue(byRef.text.contains("\"Preferences…\""), byRef.text)
    XCTAssertFalse(byRef.text.contains("Apple menu"), byRef.text)
    XCTAssertNil(byRef.appleMenu)
    // By the ref of the first item itself the read goes in, as it does for one titled "Apple".
    let own = render(retitledBar(recent: 3), root: "apple", AXTree.Options(allowZeroFrame: true, includeRoot: true, collapseAppleMenu: true))
    XCTAssertTrue(own.text.contains("\"About This Mac\"") && own.text.contains("number 2.3mf"), own.text)
    XCTAssertFalse(own.text.contains("Apple menu not expanded"), own.text)
    // A menu bar that a page draws inside a window is not the app's. A read that meets one below where it starts
    // lists its first menu like the others.
    let page = FakeAX(nodes: [
      "area": (NodeInfo(role: "AXGroup", label: "Crossings", frame: .zero), ["pagebar"]),
      "pagebar": (NodeInfo(role: "AXMenuBar", frame: .zero), ["routes", "fares"]),
      "routes": (NodeInfo(role: "AXMenuBarItem", label: "Routes", actions: ["AXPress"], frame: .zero), ["routesMenu"]),
      "routesMenu": (NodeInfo(role: "AXMenu", frame: .zero), ["islay"]),
      "islay": (NodeInfo(role: "AXMenuItem", label: "Islay", actions: ["AXPress"], frame: .zero), []),
      "fares": (NodeInfo(role: "AXMenuBarItem", label: "Fares", actions: ["AXPress"], frame: .zero), []),
    ])
    let inPage = render(page, root: "area", AXTree.Options(allowZeroFrame: true, includeRoot: true, collapseAppleMenu: true))
    XCTAssertTrue(inPage.text.contains("\"Islay\""), inPage.text)
    XCTAssertFalse(inPage.text.contains("Apple menu"), inPage.text)
    XCTAssertNil(inPage.appleMenu)
    // A read with the option that starts at such a bar by its ref does not know whose bar it is: the first menu is
    // kept shut, the read names it, and the menu after it is listed.
    let atPageBar = render(page, root: "pagebar", AXTree.Options(allowZeroFrame: true, includeRoot: true, collapseAppleMenu: true))
    XCTAssertFalse(atPageBar.text.contains("\"Islay\""), atPageBar.text)
    XCTAssertTrue(atPageBar.text.contains("\"Fares\""), atPageBar.text)
    XCTAssertNotNil(atPageBar.appleMenu)
    XCTAssertTrue(atPageBar.text.contains("… Apple menu not expanded; read it with ref \(atPageBar.appleMenu ?? "none")\n"), atPageBar.text)
  }
}
