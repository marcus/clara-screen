import CoreGraphics
import XCTest
@testable import ScreenCore

/// td-8d3d1e: modal dialogs and Open panels are listed, the front window is the one really in front, blocked input
/// names what blocks it, and a menu-bar read spends its bytes on the app's own menus.
final class StackingTests: XCTestCase {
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

  // MARK: 4: the front window

  func testTheWindowServerSettlesWhichAppIsInFront() {
    // Clara (a Safari web app) in front: its AX read fails, and a stale answer names Bambu Studio.
    XCTAssertEqual(Stacking.frontPid(ax: nil, workspace: 27776, topWindowPid: 27776), 27776)
    XCTAssertEqual(Stacking.frontPid(ax: 18016, workspace: 27776, topWindowPid: 27776), 27776, "the claim owning the front window wins")
    // A background click ordered the target's window front without activating it: Marcus's app is still in front.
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
    XCTAssertEqual(Blocker.holdingKeys([sibling, alert], keyWindow: 1), alert)
    XCTAssertEqual(Blocker.holdingKeys([sibling], keyWindow: 57700), sibling)
    XCTAssertNil(Blocker.holdingKeys([sibling], keyWindow: 1))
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
  func render(_ src: FakeAX, root: String = "bar", max: Int = 2048, _ options: AXTree.Options) -> AXTree.Result {
    let refs = RefTable<String>()
    return AXTree.render(root: root, source: src, clip: nil, maxBytes: max, maxDepth: 40, options: options) { refs.ref(for: $0, window: 1) }
  }

  func testAMenuBarReadListsTheAppleMenuWithoutItsItems() {
    let before = render(menuBar(), AXTree.Options(allowZeroFrame: true))
    XCTAssertTrue(before.truncated, "uncollapsed, Recent Items fills the read")
    XCTAssertFalse(before.text.contains("\"Select All\""), before.text)

    let r = render(menuBar(), AXTree.Options(allowZeroFrame: true, collapseAppleMenu: true))
    XCTAssertFalse(r.truncated, r.text)
    XCTAssertTrue(r.text.contains("AXMenuBarItem \"Apple\""), "the Apple menu keeps its line and ref")
    XCTAssertTrue(r.text.contains("… Apple menu not expanded; read it with ref "), r.text)
    XCTAssertFalse(r.text.contains("Recent Items") || r.text.contains("About This Mac"), r.text)
    for item in ["Import", "Select All", "Top", "Zoom", "Quit Bambu Studio"] { XCTAssertTrue(r.text.contains("\"\(item)\""), item) }
  }

  func testAQueryOrARefStillReachesInsideTheAppleMenu() {
    let q = render(menuBar(), AXTree.Options(allowZeroFrame: true, query: "recent", collapseAppleMenu: true))
    XCTAssertTrue(q.text.contains("\"Recent Items\""), q.text)
    let byRef = render(menuBar(recent: 3), root: "apple", AXTree.Options(allowZeroFrame: true, includeRoot: true, collapseAppleMenu: true))
    XCTAssertTrue(byRef.text.contains("\"About This Mac\""), byRef.text)
    XCTAssertTrue(byRef.text.contains("number 2.3mf"), byRef.text)
  }
}
