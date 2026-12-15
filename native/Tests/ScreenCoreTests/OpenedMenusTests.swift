import CoreGraphics
import XCTest
@testable import ScreenCore

/// The menus of the menu bar that acts opened, and the helper closing them itself (OpenedMenus).
///
/// The app here is a ferry timetable with two menus of its own in its bar: Route (Add Stop, and Export with As Text
/// under it) and View (Zoom). Beside it stands a ledger with one menu, Tools (Audit). Each bar starts with the
/// Apple menu, as every app's menu bar does: it is the Mac's, it only stands there, and no test goes into it.
///
/// A menu that is closed has no size, as an app's closed menu has none, and one that is open has one. A press on
/// an item with a menu under it opens that menu, a press on an item of the menu bar closes the other menus of its
/// app first, a press on a command closes every menu of its app, and a cancel closes the menu it is sent to with
/// the menus under it. What the runner hands to a worker is kept, and a test runs it when a worker would.
final class OpenedMenusTests: XCTestCase {
  typealias Menus = OpenedMenus<String>
  var mac: FakeMac!
  var leases: LeaseTable!
  var runner: Runner<FakeMac>!
  var clock = Date(timeIntervalSince1970: 2_000_000)
  var handed: [() -> Void] = []
  let clara = Agent(name: "clara", colour: "#0a0")
  let otto = Agent(name: "otto", colour: "#00a")
  let up = CGRect(x: 140, y: 24, width: 220, height: 180)

  /// A press on an item with a menu under it leaves that menu closed: it comes up later, when a test opens it.
  var opensLate = false
  /// The menu itself answers its cancel and stays up. A cancel sent to one of its items closes it.
  var menuIgnoresCancel = false
  /// Called inside a press on an item with a menu under it, before that menu opens.
  var duringPress: (() -> Void)?
  /// Called inside a cancel, before the menu closes.
  var beforeCancel: (() -> Void)?

  override func setUp() {
    mac = FakeMac()
    mac.windows[7] = WindowInfo(id: 7, pid: 200, bundle: "com.example.timetable", app: "Timetable", title: "Ferry timetable",
                                frame: CGRect(x: 100, y: 100, width: 600, height: 400))
    mac.windows[8] = WindowInfo(id: 8, pid: 300, bundle: "com.example.ledger", app: "Ledger", title: "Harbour dues",
                                frame: CGRect(x: 760, y: 100, width: 500, height: 400))
    add("bar", "AXMenuBar", actions: [])
    // The Apple menu stands first: the fake gives a bar's items in the order of their names.
    add("apple", "AXMenuBarItem", "Apple", under: "bar")
    add("route", "AXMenuBarItem", "Route", under: "bar")
    add("routeMenu", "AXMenu", under: "route", actions: ["AXCancel"])
    add("addStop", "AXMenuItem", "Add Stop", under: "routeMenu")
    add("export", "AXMenuItem", "Export", under: "routeMenu")
    add("exportMenu", "AXMenu", under: "export", actions: ["AXCancel"])
    add("asText", "AXMenuItem", "As Text", under: "exportMenu")
    add("view", "AXMenuBarItem", "View", under: "bar")
    add("viewMenu", "AXMenu", under: "view", actions: ["AXCancel"])
    add("zoom", "AXMenuItem", "Zoom", under: "viewMenu")
    mac.nodes["ok"] = NodeInfo(role: "AXButton", label: "OK", actions: ["AXPress"], frame: CGRect(x: 150, y: 150, width: 60, height: 30))
    // The other app: a ledger with one menu, Tools (Audit).
    add("ledgerBar", "AXMenuBar", actions: [])
    add("ledgerApple", "AXMenuBarItem", "Apple", under: "ledgerBar")
    add("tools", "AXMenuBarItem", "Tools", under: "ledgerBar")
    add("toolsMenu", "AXMenu", under: "tools", actions: ["AXCancel"])
    add("audit", "AXMenuItem", "Audit", under: "toolsMenu")
    mac.nodes["post"] = NodeInfo(role: "AXButton", label: "Post", actions: ["AXPress"], frame: CGRect(x: 800, y: 150, width: 60, height: 30))
    mac.onPress = { [unowned self] e in pressed(e) }
    mac.onPerform = { [unowned self] e in if mac.log.last?.hasSuffix(" AXCancel") == true { cancelled(e) } }
    leases = LeaseTable()
    runner = Runner(platform: mac, leases: leases, refs: RefTable<String>())
    runner.now = { [unowned self] in clock }
    runner.spawn = { [unowned self] work in handed.append(work) }
    try! leases.set(Lease(id: "L", agent: clara, window: 7, expires: clock.addingTimeInterval(600)))
  }

  // MARK: The app

  private func add(_ e: String, _ role: String, _ label: String = "", under parent: String? = nil, actions: [String] = ["AXPress", "AXCancel"]) {
    mac.nodes[e] = NodeInfo(role: role, label: label, actions: actions, frame: role == "AXMenu" ? .zero : CGRect(x: 140, y: 0, width: 60, height: 24))
    mac.parents[e] = parent
  }
  private func menu(under e: String) -> String? { mac.children(e).first { mac.nodes[$0]?.role == "AXMenu" } }
  private func isUp(_ menu: String) -> Bool { mac.nodes[menu]?.frame.map { $0.width > 0 || $0.height > 0 } ?? false }
  private func open(_ menu: String) { mac.nodes[menu]?.frame = up }
  /// Closes a menu and the menus under it.
  private func shut(_ menu: String) {
    mac.nodes[menu]?.frame = .zero
    for item in mac.children(menu) { if let under = self.menu(under: item) { shut(under) } }
  }
  /// The menu bar an element hangs from: each app has its own.
  private func bar(of e: String) -> String? {
    var current = e
    while let parent = mac.parents[current] {
      if mac.nodes[parent]?.role == "AXMenuBar" { return parent }
      current = parent
    }
    return nil
  }
  /// The menus of the app that `e` belongs to.
  private func menus(besides e: String) -> [String] {
    let own = bar(of: e)
    return mac.nodes.keys.filter { mac.nodes[$0]?.role == "AXMenu" && bar(of: $0) == own }
  }

  private func pressed(_ e: String) {
    guard let under = menu(under: e) else {
      // A command: choosing it closes the menus of its app.
      if mac.nodes[e]?.role == "AXMenuItem" { menus(besides: e).forEach(shut) }
      return
    }
    duringPress?()
    if mac.nodes[e]?.role == "AXMenuBarItem" { menus(besides: e).forEach(shut) }
    if !opensLate { open(under) }
  }

  private func cancelled(_ e: String) {
    beforeCancel?()
    guard (mac.performResults["AXCancel"] ?? mac.axResult) == .ok else { return }
    if mac.nodes[e]?.role == "AXMenu" { if !menuIgnoresCancel { shut(e) } }
    else if let above = mac.parents[e], mac.nodes[above]?.role == "AXMenu" { shut(above) }
  }

  // MARK: What a test does

  @discardableResult
  private func act(_ op: ActOp, _ e: String, lease: String = "L", window: UInt32 = 7, _ edit: (inout ActRequest) -> Void = { _ in }) throws -> JSON {
    // What the act itself hands to a worker is its watch for a late change of the front app: not this unit's.
    defer { handed = [] }
    runner.refs.observe(window, size: mac.windows[window]!.frame.size)
    var a = ActRequest(op: op, window: window); a.lease = lease; a.target = .ref(runner.refs.ref(for: e, window: window)); edit(&a)
    return try sentChecked(runner, mac, a)
  }
  private func error(_ f: () throws -> Any) -> ScreenError? {
    do { _ = try f(); return nil } catch { return error as? ScreenError }
  }
  private func record(_ item: String, lease: String = "L") -> Menus.Record? { runner.openedMenus.record(Menus.Key(lease: lease, item: item)) }
  /// Runs what was handed to a worker, in the order it came.
  private func work() { while !handed.isEmpty { handed.removeFirst()() } }
  /// A stop as the helper makes it: the leases end first, and then the menus are told.
  private func stop() { _ = leases.stop(now: clock); runner.menusStopped() }
  private var cancels: [String] { mac.log.filter { $0.hasSuffix(" AXCancel") } }
  private func told(_ lease: String = "L") -> JSON { runner.releaseMenus(forLease: lease) }
  private func second(_ agent: Agent, lease: String, window: UInt32?) throws {
    try leases.set(Lease(id: lease, agent: agent, window: window, expires: clock.addingTimeInterval(600)))
  }

  // MARK: What is written down

  func testAPressThatOpensAMenuOfTheMenuBarIsWrittenDownWithItsLease() throws {
    try act(.press, "route")
    let r = try XCTUnwrap(record("route"))
    XCTAssertEqual(r.depth, 0)
    XCTAssertFalse(r.statusItem)
    XCTAssertEqual(r.agent, "clara")
    XCTAssertNil(r.hold, "no foreground lease was held")
    XCTAssertEqual(r.pressing, 0, "the press is over")
    XCTAssertTrue(r.seen, "the look as the act ended read the menu open")
    XCTAssertNil(r.cause)
    // An item of the open menu with a menu under it: one menu is open above the one it opens.
    try act(.click, "export")
    XCTAssertEqual(record("export")?.depth, 1)
    XCTAssertTrue(isUp("exportMenu"))
    // An action by its name is a press like the others.
    try act(.action, "view") { $0.action = "press" }
    XCTAssertNotNil(record("view"))
  }

  func testAPressOfWhichNothingWentOutLeavesNothingOnTheRecord() {
    // Refused after the record was written and before anything was sent.
    let refused = error { try self.act(.press, "route") { $0.confirm = true } }
    XCTAssertEqual(refused?.code, .badRequest)
    XCTAssertEqual(refused?.extra["input_sent"] as? Bool, false)
    XCTAssertNil(record("route"))
    stop()
    XCTAssertTrue(handed.isEmpty, "there is nothing to close")
  }

  func testAPressOnTheFirstItemOfTheBarWritesNothingDown() {
    // The Apple menu is refused where it stands, before anything is written down or sent.
    let refused = error { try self.act(.press, "apple") }
    XCTAssertEqual(refused?.code, .badRequest)
    XCTAssertEqual(refused?.extra["reason"] as? String, "apple_menu")
    XCTAssertEqual(refused?.extra["input_sent"] as? Bool, false)
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("perform ") }, "nothing was pressed")
    XCTAssertNil(record("apple"))
    XCTAssertTrue(runner.openedMenus.live().isEmpty)
    stop()
    XCTAssertTrue(handed.isEmpty, "there is nothing to close")
  }

  func testOnlyAMenuThatHangsFromTheMenuBarIsWrittenDown() throws {
    // A context menu hangs from the window, and so does the menu of a pop-up button.
    mac.nodes["notes"] = NodeInfo(role: "AXTextArea", frame: CGRect(x: 150, y: 220, width: 300, height: 120))
    add("context", "AXMenu", under: "notes", actions: ["AXCancel"])
    add("share", "AXMenuItem", "Share", under: "context")
    add("shareMenu", "AXMenu", under: "share", actions: ["AXCancel"])
    mac.nodes["pier"] = NodeInfo(role: "AXPopUpButton", label: "Pier", actions: ["AXPress"], frame: CGRect(x: 150, y: 360, width: 120, height: 24))
    add("pierMenu", "AXMenu", under: "pier", actions: ["AXCancel"])
    for e in ["share", "pier"] {
      try act(.press, e)
      XCTAssertTrue(mac.log.contains("perform \(e) AXPress"), e)
    }
    // A command opens nothing, and a cancel closes.
    try act(.press, "addStop")
    try act(.action, "route") { $0.action = "cancel" }
    XCTAssertTrue(mac.log.contains("perform route AXCancel"))
    // A click at a point names no element.
    var click = ActRequest(op: .click, window: 7); click.lease = "L"; click.target = .point(CGPoint(x: 60, y: 60))
    _ = try sentChecked(runner, mac, click)
    // Only a press, a click and an action by its name can open a menu.
    let lease = try XCTUnwrap(leases.all.first { $0.id == "L" })
    for op in ActOp.allCases where ![.press, .click, .action].contains(op) {
      var other = ActRequest(op: op, window: 7); other.lease = "L"; other.target = .ref(runner.refs.ref(for: "route", window: 7))
      XCTAssertNil(runner.menuOpening("route", mac.nodes["route"], other, mac.windows[7]!, lease), op.rawValue)
    }
    XCTAssertTrue(runner.openedMenus.live().isEmpty, "none of them is on the record")
    handed = []
    stop()
    XCTAssertTrue(handed.isEmpty)
  }

  func testAStatusItemsMenuIsThereOnlyWhileItIsUp() throws {
    mac.windows[30] = WindowInfo(id: 30, pid: 439, bundle: "", app: "Window Server", title: "Menubar",
                                 frame: CGRect(x: 0, y: 0, width: 3008, height: 30), systemChrome: true)
    mac.chrome = [30]
    try second(clara, lease: "M", window: 30)
    mac.nodes["tide"] = NodeInfo(role: "AXMenuBarItem", subrole: "AXMenuExtra", label: "Tide clock", actions: ["AXPress"],
                                 frame: CGRect(x: 2800, y: 0, width: 22, height: 30))
    mac.onPress = { [unowned self] e in if e == "tide" { add("tideMenu", "AXMenu", under: "tide", actions: ["AXCancel"]); open("tideMenu") } }
    try act(.press, "tide", lease: "M", window: 30)
    let r = try XCTUnwrap(record("tide", lease: "M"))
    XCTAssertTrue(r.statusItem)
    XCTAssertTrue(r.seen)
    // The person's key while it is up: it is closed like any other.
    runner.menusPersonActed(kind: "key"); work()
    XCTAssertEqual(cancels, ["perform tideMenu AXCancel"])
    XCTAssertEqual(told("M")["closed"] as? Bool, true)
    // Its menu went away with nobody telling the helper: nothing under the item reads as closed there.
    mac.log = []
    try act(.press, "tide", lease: "M", window: 30)
    mac.nodes["tideMenu"] = nil; mac.parents["tideMenu"] = nil
    stop(); work()
    XCTAssertTrue(cancels.isEmpty)
    let after = told("M")
    XCTAssertEqual(after["closed"] as? Bool, true)
    XCTAssertEqual(after["seen"] as? Bool, true)
  }

  // MARK: The causes

  func testAStopClosesTheMenuFromAWorkerAndNotWhereTheStopRuns() throws {
    var logged: [String] = []
    runner.trace = { logged.append($0) }
    try act(.press, "route")
    let pauses = mac.paused.count
    stop()
    XCTAssertEqual(handed.count, 1, "the close is handed to a worker")
    XCTAssertTrue(cancels.isEmpty, "and where the stop runs the app is asked for nothing")
    XCTAssertEqual(mac.paused.count, pauses, "and nothing is waited for")
    XCTAssertEqual(record("route")?.cause, .stopped)
    XCTAssertTrue(isUp("routeMenu"))
    work()
    XCTAssertEqual(cancels, ["perform routeMenu AXCancel"])
    XCTAssertEqual(mac.performLimits["perform routeMenu AXCancel"], 1, "the app is given one second to answer")
    XCTAssertFalse(isUp("routeMenu"))
    XCTAssertEqual(logged, ["menu: stopped, seen true, closed true"], "the helper's log says why, and names no menu")
    // A second stop has nothing left to close.
    stop()
    XCTAssertTrue(handed.isEmpty)
    let reply = told()
    XCTAssertEqual(reply["released"] as? Bool, true)
    XCTAssertEqual(reply["seen"] as? Bool, true)
    XCTAssertEqual(reply["closed"] as? Bool, true)
    XCTAssertEqual(reply["cause"] as? String, "stopped")
    XCTAssertNil(reply["kind"])
  }

  func testAStopOnOneAgentClosesTheMenusItOpenedAndNoOthers() throws {
    try second(otto, lease: "O", window: 8)
    try act(.press, "route")
    try act(.press, "tools", lease: "O", window: 8)
    runner.menusStopped(agent: "otto"); work()
    XCTAssertEqual(cancels, ["perform toolsMenu AXCancel"])
    XCTAssertTrue(isUp("routeMenu"))
    XCTAssertNil(record("route")?.cause)
    XCTAssertEqual(told("O")["cause"] as? String, "stopped")
  }

  func testThePersonsInputClosesEveryMenuOnTheRecordAndSaysWhichKind() throws {
    try second(otto, lease: "O", window: 8)
    for kind in ["click", "key", "scroll"] {
      mac.log = []
      try act(.press, "route")
      try act(.press, "tools", lease: "O", window: 8)
      runner.menusPersonActed(kind: kind)
      XCTAssertEqual(handed.count, 1, "the tap only notes it: \(kind)")
      XCTAssertTrue(cancels.isEmpty, kind)
      work()
      XCTAssertEqual(Set(cancels), ["perform routeMenu AXCancel", "perform toolsMenu AXCancel"], kind)
      for lease in ["L", "O"] {
        let reply = told(lease)
        XCTAssertEqual(reply["cause"] as? String, "user_input", kind)
        XCTAssertEqual(reply["kind"] as? String, kind)
        XCTAssertEqual(reply["closed"] as? Bool, true, kind)
      }
    }
  }

  func testTheEndOfTheLeaseClosesTheMenusOpenedUnderIt() throws {
    try second(otto, lease: "O", window: 8)
    try act(.press, "route")
    try act(.press, "tools", lease: "O", window: 8)
    // Given back, run out, or gone with its client: the lease is off the table, and the helper is told which.
    runner.menusLeaseEnded(try XCTUnwrap(leases.clear("L"))); work()
    XCTAssertEqual(cancels, ["perform routeMenu AXCancel"])
    XCTAssertTrue(isUp("toolsMenu"), "another lease's menu is left alone")
    // What became of it is still told, to whoever asks with that lease.
    let reply = told()
    XCTAssertEqual(reply["cause"] as? String, "lease_ended")
    XCTAssertEqual(reply["closed"] as? Bool, true)
  }

  func testTheEndOfTheForegroundHoldClosesWhatItsAgentOpenedUnderIt() throws {
    try second(clara, lease: "F", window: nil)
    try act(.press, "route")
    XCTAssertEqual(record("route")?.hold, "F")
    runner.menusLeaseEnded(try XCTUnwrap(leases.clear("F"))); work()
    XCTAssertEqual(cancels, ["perform routeMenu AXCancel"])
    XCTAssertEqual(told()["cause"] as? String, "lease_ended")
    // Another agent's hold is not this one's: its end closes nothing here.
    mac.log = []
    try second(otto, lease: "G", window: nil)
    try act(.press, "route")
    XCTAssertNil(record("route")?.hold)
    runner.menusLeaseEnded(try XCTUnwrap(leases.clear("G")))
    XCTAssertTrue(handed.isEmpty)
    XCTAssertTrue(isUp("routeMenu"))
    // A hold that the agent took after its first press of the item is written down at its next press of it.
    try second(clara, lease: "H", window: nil)
    try act(.press, "route")
    XCTAssertEqual(record("route")?.hold, "H")
    runner.menusLeaseEnded(try XCTUnwrap(leases.clear("H"))); work()
    XCTAssertEqual(cancels, ["perform routeMenu AXCancel"])
    XCTAssertFalse(isUp("routeMenu"))
  }

  func testALockClosesTheMenuAndAnAppThatDidNotAnswerIsAskedAgainAtTheUnlock() throws {
    try second(clara, lease: "L2", window: 8)
    try act(.press, "route")
    try act(.press, "tools", lease: "L2", window: 8)
    mac.locked = true
    // The ledger answers. The timetable does not: its menu stays up under the lock.
    mac.onPerform = { [unowned self] e in
      guard mac.log.last?.hasSuffix(" AXCancel") == true else { return }
      mac.performResults["AXCancel"] = e == "toolsMenu" ? .ok : .failed("the app did not answer")
      cancelled(e)
    }
    runner.menusScreenLocked(true); work()
    XCTAssertFalse(isUp("toolsMenu"))
    XCTAssertTrue(isUp("routeMenu"))
    XCTAssertEqual(record("route")?.cause, .locked)
    XCTAssertEqual(record("route")?.live, true, "it is still on the record")
    XCTAssertEqual(cancels.filter { $0.contains("routeMenu") }.count, 1)
    // The unlock: only what the lock left open is tried again.
    mac.locked = false
    mac.onPerform = { [unowned self] e in if mac.log.last?.hasSuffix(" AXCancel") == true { mac.performResults = [:]; cancelled(e) } }
    runner.menusScreenLocked(false); work()
    XCTAssertFalse(isUp("routeMenu"))
    XCTAssertEqual(cancels.filter { $0.contains("routeMenu") }.count, 2)
    XCTAssertEqual(cancels.filter { $0.contains("toolsMenu") }.count, 1, "the one that closed is not asked again")
    let reply = told()
    XCTAssertEqual(reply["cause"] as? String, "locked")
    XCTAssertEqual(reply["closed"] as? Bool, true)
  }

  func testAnUnlockClosesNothingThatNoLockLeftOpen() throws {
    try act(.press, "route")
    runner.menusScreenLocked(false)
    XCTAssertTrue(handed.isEmpty)
    XCTAssertNil(record("route")?.cause)
    XCTAssertTrue(isUp("routeMenu"))
  }

  func testTheFirstCauseStays() throws {
    try act(.press, "route")
    stop()
    runner.menusPersonActed(kind: "key")
    work()
    XCTAssertEqual(cancels, ["perform routeMenu AXCancel"], "closed once")
    let reply = told()
    XCTAssertEqual(reply["cause"] as? String, "stopped")
    XCTAssertNil(reply["kind"])
  }

  func testAnAppThatDidNotAnswerIsAskedAgainAtTheNextCause() throws {
    try act(.press, "route")
    mac.performResults["AXCancel"] = .failed("the app did not answer")
    runner.menusPersonActed(kind: "scroll"); work()
    XCTAssertTrue(isUp("routeMenu"))
    let first = cancels.count
    mac.performResults = [:]
    runner.menusPersonActed(kind: "key"); work()
    XCTAssertFalse(isUp("routeMenu"))
    XCTAssertEqual(cancels.count, first + 1)
    let reply = told()
    XCTAssertEqual(reply["cause"] as? String, "user_input")
    XCTAssertEqual(reply["kind"] as? String, "scroll", "what came first")
  }

  func testAMenuWithACauseOnItIsLeftForItsCloseByALaterLook() throws {
    try act(.press, "route")
    mac.performResults["AXCancel"] = .failed("the app did not answer")
    runner.menusPersonActed(kind: "key"); work()
    mac.performResults = [:]
    // Its app closes it. A later act of the agent looks at the record and leaves this one where it is.
    shut("routeMenu")
    try act(.press, "ok")
    let reply = told()
    XCTAssertEqual(reply["cause"] as? String, "user_input", "whoever asks is still told why")
    XCTAssertEqual(reply["closed"] as? Bool, true)
  }

  // MARK: What is cancelled

  func testOnlyWhatReadsAsAMenuUnderThePressedItemIsCancelled() throws {
    try act(.press, "route")
    // Where the menu was, a sheet stands now, with a cancel of its own.
    mac.nodes["routeMenu"] = NodeInfo(role: "AXSheet", actions: ["AXCancel"], frame: up)
    add("discard", "AXButton", "Cancel", under: "routeMenu")
    stop(); work()
    XCTAssertTrue(cancels.isEmpty, "a sheet is never cancelled")
    let reply = told()
    XCTAssertEqual(reply["closed"] as? Bool, false, "the helper cannot say the menu is closed")
    XCTAssertEqual(reply["cause"] as? String, "stopped")
    XCTAssertTrue(cancels.isEmpty)
    // The item itself is something else now, with an open menu under it: that is no menu of this record.
    leases.arm()
    try second(clara, lease: "L", window: 7)
    mac.nodes["viewMenu"]?.frame = .zero
    try act(.press, "view")
    mac.nodes["view"] = NodeInfo(role: "AXPopUpButton", label: "View", actions: ["AXPress"], frame: CGRect(x: 200, y: 0, width: 60, height: 24))
    stop(); work()
    XCTAssertTrue(cancels.isEmpty)
    XCTAssertTrue(isUp("viewMenu"), "left as it is")
  }

  func testAMenuThatReadsClosedIsNotCancelled() throws {
    try act(.press, "route")
    shut("routeMenu")   // its app closed it
    let pauses = mac.paused.count
    stop(); work()
    XCTAssertTrue(cancels.isEmpty)
    XCTAssertEqual(mac.paused.count, pauses, "a menu that was up and is gone is not waited for")
    let reply = told()
    XCTAssertEqual(reply["closed"] as? Bool, true)
    XCTAssertEqual(reply["seen"] as? Bool, true, "it was read open after its press")
  }

  func testAMenuThatDoesNotSayWhereItIsGetsTheCancel() throws {
    try act(.press, "route")
    mac.nodes["routeMenu"]?.frame = nil
    stop(); work()
    XCTAssertEqual(cancels, ["perform routeMenu AXCancel"])
    XCTAssertEqual(told()["closed"] as? Bool, true, "it reads closed after the cancel")
    // One that still does not say is not called closed.
    leases.arm()
    try second(clara, lease: "L", window: 7)
    mac.log = []
    try act(.press, "route")
    mac.nodes["routeMenu"]?.frame = nil
    mac.onPerform = nil
    stop(); work()
    XCTAssertEqual(cancels.first, "perform routeMenu AXCancel")
    XCTAssertEqual(told()["closed"] as? Bool, false)
  }

  func testAMenuThatStaysUpAfterItsOwnCancelIsClosedThroughOneOfItsItems() throws {
    // The first thing in the menu takes no cancel.
    add("aDivider", "AXMenuItem", under: "routeMenu", actions: [])
    menuIgnoresCancel = true
    try act(.press, "route")
    stop()
    let before = mac.paused.count
    work()
    XCTAssertEqual(cancels, ["perform routeMenu AXCancel", "perform addStop AXCancel"])
    XCTAssertEqual(Array(mac.paused.dropFirst(before)), Array(repeating: 0.05, count: 5), "four looks for the menu to go, and one after the item's cancel")
    XCTAssertEqual(mac.performLimits["perform addStop AXCancel"], 1)
    XCTAssertFalse(isUp("routeMenu"))
    XCTAssertEqual(told()["closed"] as? Bool, true)
  }

  func testAMenuIsGivenAMomentToGoBeforeAnItemOfItIsCancelled() throws {
    menuIgnoresCancel = true
    try act(.press, "route")
    stop()
    // It answers its cancel and is gone a moment later.
    var looks = 0
    mac.onPause = { [unowned self] in looks += 1; if looks == 2 { shut("routeMenu") } }
    let before = mac.paused.count
    work()
    XCTAssertEqual(cancels, ["perform routeMenu AXCancel"], "no second cancel")
    XCTAssertEqual(Array(mac.paused.dropFirst(before)), [0.05, 0.05])
    XCTAssertEqual(told()["closed"] as? Bool, true)
  }

  func testTheOutermostMenuIsClosedFirstAndTakesTheMenusUnderItAlong() throws {
    try act(.press, "route")
    try act(.press, "export")
    XCTAssertTrue(isUp("exportMenu"))
    stop(); work()
    XCTAssertEqual(cancels, ["perform routeMenu AXCancel"], "the submenu read closed by the time its turn came")
    XCTAssertFalse(isUp("exportMenu"))
    XCTAssertEqual(told()["closed"] as? Bool, true)
  }

  func testOneCloseOfAMenuAtATime() throws {
    try act(.press, "route")
    var again = true
    beforeCancel = { [unowned self] in
      guard again else { return }
      again = false
      // A second cause comes while the first close is at the app.
      runner.menusPersonActed(kind: "key"); work()
    }
    stop(); work()
    XCTAssertEqual(cancels, ["perform routeMenu AXCancel"])
    XCTAssertEqual(told()["cause"] as? String, "stopped")
  }

  // MARK: A menu on its way up

  func testAMenuThatComesUpAfterTheStopIsWaitedForAndClosed() throws {
    opensLate = true
    try act(.press, "route")
    XCTAssertEqual(record("route")?.seen, false)
    stop()
    let before = mac.paused.count
    var looks = 0
    mac.onPause = { [unowned self] in looks += 1; if looks == 3 { open("routeMenu") } }
    work()
    XCTAssertEqual(cancels, ["perform routeMenu AXCancel"])
    XCTAssertFalse(isUp("routeMenu"))
    XCTAssertEqual(Array(mac.paused.dropFirst(before).prefix(3)), [0.1, 0.1, 0.1])
    let reply = told()
    XCTAssertEqual(reply["seen"] as? Bool, true)
    XCTAssertEqual(reply["closed"] as? Bool, true)
  }

  func testAPressThatOpenedNothingIsWaitedForNoLongerThanAMenuIsGivenToComeUp() throws {
    opensLate = true
    try act(.press, "route")
    stop()
    let before = mac.paused.count
    work()
    XCTAssertEqual(Array(mac.paused.dropFirst(before)), Array(repeating: 0.1, count: 20), "two seconds, in twenty looks")
    XCTAssertTrue(cancels.isEmpty)
    let reply = told()
    XCTAssertEqual(reply["seen"] as? Bool, false)
    XCTAssertEqual(reply["closed"] as? Bool, true)
    // Once that time is over there is nothing to wait for.
    leases.arm()
    try second(clara, lease: "L", window: 7)
    try act(.press, "route")
    clock += MenuClosing.settle
    stop()
    let later = mac.paused.count
    work()
    XCTAssertEqual(mac.paused.count, later)
    XCTAssertEqual(told()["closed"] as? Bool, true)
  }

  func testASubmenuIsWaitedForOnlyWhileTheMenuItsItemStandsInIsUp() throws {
    try act(.press, "route")
    opensLate = true
    try act(.press, "export")
    XCTAssertEqual(record("export")?.seen, false)
    // The stop closes the menu of the bar. The submenu's item then stands in a closed menu, where nothing can come
    // up under it, so its two seconds are not waited out.
    stop()
    let before = mac.paused.count
    work()
    XCTAssertEqual(cancels, ["perform routeMenu AXCancel"])
    XCTAssertEqual(Array(mac.paused.dropFirst(before)), [0.05], "one look after the cancel, and no wait for the submenu")
    XCTAssertEqual(told()["closed"] as? Bool, true)
    // While the menu its item stands in is up, a submenu on its way is waited for as any menu is. Here the end of
    // the hold closes the submenu alone, which the agent pressed open under it.
    leases.arm()
    try second(clara, lease: "L", window: 7)
    opensLate = false
    mac.log = []
    try act(.press, "route")
    try second(clara, lease: "F", window: nil)
    opensLate = true
    try act(.press, "export")
    XCTAssertEqual(record("export")?.hold, "F")
    runner.menusLeaseEnded(try XCTUnwrap(leases.clear("F")))
    var looks = 0
    mac.onPause = { [unowned self] in looks += 1; if looks == 3 { open("exportMenu") } }
    let later = mac.paused.count
    work()
    XCTAssertEqual(cancels, ["perform exportMenu AXCancel"])
    XCTAssertEqual(Array(mac.paused.dropFirst(later).prefix(3)), [0.1, 0.1, 0.1])
    XCTAssertTrue(isUp("routeMenu"), "the menu that the hold did not open is left up")
  }

  func testACauseThatComesWhileThePressIsGoingOutIsClosedByTheActItself() throws {
    duringPress = { [unowned self] in
      // The stop comes inside the press, and its worker looks at once: no menu is up yet.
      stop(); work()
      XCTAssertEqual(record("route")?.live, true, "the record stays while the press is going out")
    }
    // The press had gone out by then, and the act answers for it as it would have.
    XCTAssertEqual(try act(.press, "route")["input_sent"] as? Bool, true)
    XCTAssertEqual(cancels, ["perform routeMenu AXCancel"], "the act closed the menu its press opened")
    XCTAssertFalse(isUp("routeMenu"))
    let reply = told()
    XCTAssertEqual(reply["cause"] as? String, "stopped")
    XCTAssertEqual(reply["closed"] as? Bool, true)
  }

  func testAnActWhosePressMetACloseUnderWayWaitsForItAndClosesTheMenuItself() throws {
    try act(.press, "route")
    let key = Menus.Key(lease: "L", item: "route")
    // The person's key in another app: this agent's input is not held, and a worker has taken the close.
    runner.menusPersonActed(kind: "key")
    handed = []
    let taken = try XCTUnwrap(runner.openedMenus.beginClose(key))
    // The item is pressed again while that close is at the app. The worker's cancel lands first and its close is
    // over while the act waits. The press then brings the menu up again.
    var pressedAgain = false, waits = 0
    duringPress = { pressedAgain = true }
    mac.onPause = { [unowned self] in
      guard pressedAgain, waits < 3, let r = runner.openedMenus.record(key), r.pressing == 0, r.closing else { return }
      waits += 1
      if waits == 3 { runner.openedMenus.endClose(taken, seen: true, closed: true, now: clock) }
    }
    clock += 1
    try act(.press, "route")
    XCTAssertEqual(waits, 3, "the act waited for the close that was under way")
    XCTAssertEqual(cancels, ["perform routeMenu AXCancel"], "and closed the menu that its own press had brought up")
    XCTAssertFalse(isUp("routeMenu"))
    let reply = told()
    XCTAssertEqual(reply["cause"] as? String, "user_input")
    XCTAssertEqual(reply["closed"] as? Bool, true)
    XCTAssertEqual(cancels.count, 1)
  }

  func testACauseWhoseCloseHasNotBegunIsNotLostToAPressOfTheSameItem() throws {
    try act(.press, "route")
    // The person's key in another app: the cause is written down, and the worker that closes has not started.
    runner.menusPersonActed(kind: "key")
    let worker = handed
    handed = []
    XCTAssertEqual(worker.count, 1)
    // The item is pressed again before the worker starts. It runs inside that press, before the menu comes up
    // again: it closes the menu that was up, and the press then opens it once more.
    var ran = false
    duringPress = { ran = true; worker.forEach { $0() } }
    try act(.press, "route")
    XCTAssertTrue(ran)
    XCTAssertFalse(isUp("routeMenu"), "the act closed the menu that its press brought up after the worker's close")
    XCTAssertEqual(cancels, ["perform routeMenu AXCancel", "perform routeMenu AXCancel"])
    let reply = told()
    XCTAssertEqual(reply["cause"] as? String, "user_input")
    XCTAssertEqual(reply["closed"] as? Bool, true)
  }

  // MARK: Off the record

  func testAMenuThatReadsClosedAfterALaterActIsOffTheRecord() throws {
    try act(.press, "route")
    try act(.press, "addStop")   // the command closes it
    XCTAssertNil(record("route"))
    // The person opens the same menu themselves, and clicks in it: it is theirs.
    open("routeMenu")
    runner.menusPersonActed(kind: "click")
    XCTAssertTrue(handed.isEmpty)
    XCTAssertTrue(cancels.isEmpty)
    XCTAssertTrue(isUp("routeMenu"))
    XCTAssertEqual(told()["released"] as? Bool, false)
  }

  func testAnActUnderAnotherLeaseOfTheSameAgentLooksAsWell() throws {
    try second(clara, lease: "L2", window: 8)
    try act(.press, "route")
    shut("routeMenu")   // its app closed it
    try act(.press, "post", lease: "L2", window: 8)
    XCTAssertNil(record("route"), "the agent's next act found it closed")
    // Another agent's act is not that agent's look.
    try act(.press, "route")
    shut("routeMenu")
    _ = leases.clear("L2")
    try second(otto, lease: "O", window: 8)
    try act(.press, "post", lease: "O", window: 8)
    XCTAssertNotNil(record("route"))
  }

  func testAMenuNotYetSeenStaysOnTheRecordForAsLongAsAMenuIsGivenToComeUp() throws {
    opensLate = true
    try act(.press, "route")
    try act(.press, "ok")
    XCTAssertNotNil(record("route"), "it may still come up")
    // It does: the next cause closes it.
    open("routeMenu")
    runner.menusPersonActed(kind: "key"); work()
    XCTAssertEqual(cancels, ["perform routeMenu AXCancel"])
    _ = told()
    // A press that opened nothing is off the record once that time is over.
    try act(.press, "route")
    XCTAssertNotNil(record("route"))
    clock += MenuClosing.settle
    try act(.press, "ok")
    XCTAssertNil(record("route"))
  }

  func testAMoveOfThePersonsPointerLooksAgainAndClosesNothing() throws {
    try act(.press, "route")
    runner.menusPersonMoved()
    XCTAssertEqual(handed.count, 1, "the look goes from a worker")
    work()
    XCTAssertTrue(cancels.isEmpty)
    XCTAssertTrue(isUp("routeMenu"))
    XCTAssertNil(record("route")?.cause)
    // Not at every move.
    runner.menusPersonMoved()
    XCTAssertTrue(handed.isEmpty)
    clock += MenuClosing.lookEvery
    // The app closed the menu itself. The next move finds that, before the person's click can open it again.
    shut("routeMenu")
    runner.menusPersonMoved(); work()
    XCTAssertNil(record("route"))
    open("routeMenu")
    runner.menusPersonActed(kind: "click")
    XCTAssertTrue(handed.isEmpty, "the menu the person opened is theirs")
    XCTAssertTrue(isUp("routeMenu"))
    // With nothing on the record a move is nothing.
    clock += 1
    runner.menusPersonMoved()
    XCTAssertTrue(handed.isEmpty)
    // A clock that was set back does not keep the look from being made.
    try act(.press, "view")
    clock += 1
    runner.menusPersonMoved(); work()
    clock -= 60
    runner.menusPersonMoved()
    XCTAssertEqual(handed.count, 1)
    // One look at a time: while one is still at the app, a move starts no other.
    clock += 1
    runner.menusPersonMoved()
    XCTAssertEqual(handed.count, 1)
    work()
    clock += 1
    runner.menusPersonMoved()
    XCTAssertEqual(handed.count, 1, "the look before it is over")
  }

  func testAnAppsMenuBarItemWithNothingUnderItIsNotTakenForClosed() throws {
    try act(.press, "route")
    // The app does not say what is under the item.
    mac.parents["routeMenu"] = nil
    try act(.press, "ok")
    XCTAssertNotNil(record("route"), "the look leaves it on the record")
    stop(); work()
    XCTAssertTrue(cancels.isEmpty, "there is nothing to send the cancel to")
    XCTAssertEqual(record("route")?.live, true)
    // It answers again: whoever asks gets it closed.
    mac.parents["routeMenu"] = "route"
    let reply = told()
    XCTAssertEqual(cancels, ["perform routeMenu AXCancel"])
    XCTAssertEqual(reply["closed"] as? Bool, true)
    XCTAssertEqual(reply["cause"] as? String, "stopped")
  }

  func testAnItemThatDoesNotAnswerIsNotTakenForGone() throws {
    try act(.press, "route")
    for silent in [ElementRead.unresponsive, .denied] {
      mac.liveReadOverride["route"] = silent
      try act(.press, "ok")
      XCTAssertNotNil(record("route"))
    }
    stop(); work()
    XCTAssertTrue(cancels.isEmpty, "there is nothing to send the cancel to")
    XCTAssertEqual(record("route")?.live, true, "and nothing says that the menu is closed")
    mac.liveReadOverride = [:]
    XCTAssertEqual(told()["closed"] as? Bool, true)
    XCTAssertEqual(cancels, ["perform routeMenu AXCancel"])
  }

  func testAnItemThatIsGoneHasNoMenuLeftToClose() throws {
    try act(.press, "route")
    mac.nodes["route"] = nil   // the app took the item away, and its menu with it
    stop(); work()
    XCTAssertTrue(cancels.isEmpty)
    let reply = told()
    XCTAssertEqual(reply["closed"] as? Bool, true)
    XCTAssertEqual(reply["cause"] as? String, "stopped")
  }

  // MARK: The release

  func testAReleaseIsAskedOfNoLeaseNoStopAndNoLock() throws {
    var logged: [String] = []
    runner.trace = { logged.append($0) }
    try act(.press, "route")
    _ = leases.stop(now: clock)   // stopped, and the lease is gone with it
    mac.locked = true
    let reply = told()
    XCTAssertEqual(cancels, ["perform routeMenu AXCancel"])
    XCTAssertTrue(handed.isEmpty, "closed here and now")
    XCTAssertEqual(reply["released"] as? Bool, true)
    XCTAssertEqual(reply["seen"] as? Bool, true)
    XCTAssertEqual(reply["closed"] as? Bool, true)
    XCTAssertNil(reply["cause"], "the helper had not closed it for a cause of its own")
    XCTAssertEqual(logged, ["menu: release, seen true, closed true"])
    // Told once, and a lease with nothing on the record has nothing to let go.
    XCTAssertEqual(told()["released"] as? Bool, false)
    XCTAssertEqual(told("nobody")["released"] as? Bool, false)
  }

  func testAReleaseWaitsForACloseThatIsUnderWay() throws {
    try act(.press, "route")
    let key = Menus.Key(lease: "L", item: "route")
    let taken = try XCTUnwrap(runner.openedMenus.beginClose(key), "a worker has taken the close")
    var waits = 0
    mac.onPause = { [unowned self] in
      waits += 1
      if waits == 3 { shut("routeMenu"); runner.openedMenus.endClose(taken, seen: true, closed: true, now: clock) }
    }
    let reply = told()
    XCTAssertEqual(waits, 3)
    XCTAssertTrue(cancels.isEmpty, "no second cancel beside the worker's")
    XCTAssertEqual(reply["closed"] as? Bool, true)
    // A close that does not end is waited for three seconds and no longer.
    try act(.press, "view")
    XCTAssertNotNil(runner.openedMenus.beginClose(Menus.Key(lease: "L", item: "view")))
    mac.onPause = nil
    let before = mac.paused.count
    let late = told()
    XCTAssertEqual(Array(mac.paused.dropFirst(before)), Array(repeating: 0.05, count: 60))
    XCTAssertEqual(late["closed"] as? Bool, false)
    XCTAssertTrue(cancels.isEmpty)
  }

  func testWhatBecameOfAMenuIsKeptForAWhileAndNoLonger() throws {
    try act(.press, "route")
    runner.menusPersonActed(kind: "key"); work()
    clock += MenuClosing.noteKept - 1
    try act(.press, "ok")
    XCTAssertNotNil(record("route"), "kept for the one who asks")
    clock += 1
    XCTAssertEqual(told()["released"] as? Bool, false, "and no longer")
    // With nobody asking, the next act clears it away.
    try act(.press, "route")
    runner.menusPersonActed(kind: "key"); work()
    clock += MenuClosing.noteKept
    try act(.press, "ok")
    XCTAssertNil(record("route"))
  }

  func testACauseThatClosedAnEarlierMenuIsNoNewsOfTheOneTheLeaseHasNow() throws {
    try act(.press, "route")
    runner.menusPersonActed(kind: "key"); work()
    clock += 1
    try act(.press, "view")
    let reply = told()
    XCTAssertEqual(cancels, ["perform routeMenu AXCancel", "perform viewMenu AXCancel"])
    XCTAssertEqual(reply["closed"] as? Bool, true)
    XCTAssertNil(reply["cause"], "the menu it has now was closed because it asked")
  }

  func testAPressAfterACloseThatFailedOpensTheMenuAnew() throws {
    try act(.press, "route")
    mac.performResults["AXCancel"] = .failed("the app did not answer")
    runner.menusPersonActed(kind: "key"); work()
    XCTAssertEqual(record("route")?.cause, .userInput)
    mac.performResults = [:]
    clock += 1
    try act(.press, "route")
    XCTAssertNil(record("route")?.cause, "that cause is over: the act passed every gate")
    let reply = told()
    XCTAssertEqual(reply["closed"] as? Bool, true)
    XCTAssertNil(reply["cause"])
  }

  // MARK: Where it runs

  func testTheRecordsLockIsHeldForTheTableOnly() throws {
    var free: [Bool] = []
    beforeCancel = { [unowned self] in free.append(runner.openedMenus.lockIsFree) }
    opensLate = true
    try act(.press, "route")
    stop()
    var looks = 0
    mac.onPause = { [unowned self] in
      free.append(runner.openedMenus.lockIsFree)
      looks += 1
      if looks == 2 { open("routeMenu") }
    }
    work()
    XCTAssertEqual(cancels.count, 1)
    // The same for a release, which closes where it is asked.
    leases.arm()
    try second(clara, lease: "L", window: 7)
    opensLate = false
    try act(.press, "view")
    _ = told()
    XCTAssertEqual(cancels.count, 2)
    XCTAssertGreaterThanOrEqual(free.count, 4, "asked inside each call to the app and each wait")
    XCTAssertEqual(free.filter { !$0 }.count, 0)
  }

  func testAReleaseGoesOnTheLaneOfWhatOnlyLetsGo() {
    XCTAssertEqual(RequestGate.lane("menu_release"), .priority)
    XCTAssertEqual(RequestGate.lane("pointer_release"), .priority)
    XCTAssertEqual(RequestGate.lane("act"), .worker)
  }

  // MARK: The table

  func testTheTableKeepsARecordThatWasPressedAgainSinceTheLook() {
    let table = Menus()
    let key = Menus.Key(lease: "L", item: "route")
    let first = clock, again = clock.addingTimeInterval(1)
    XCTAssertTrue(table.pressing(key, depth: 0, statusItem: false, hold: nil, agent: "clara", now: first))
    table.pressed(key, fresh: true, sent: true)
    XCTAssertFalse(table.pressing(key, depth: 0, statusItem: false, hold: nil, agent: "clara", now: again), "the same menu")
    table.pressed(key, fresh: false, sent: true)
    table.dropIdle(key, pressedAt: first)
    XCTAssertNotNil(table.record(key), "the look was of the press before")
    table.dropIdle(key, pressedAt: again)
    XCTAssertNil(table.record(key))
  }

  func testTheTableLooksOnlyAtAMenuThatNothingIsBeingDoneWith() {
    let table = Menus()
    let key = Menus.Key(lease: "L", item: "route")
    XCTAssertTrue(table.pressing(key, depth: 0, statusItem: false, hold: nil, agent: "clara", now: clock))
    XCTAssertTrue(table.idle().isEmpty, "its press is going out")
    table.pressed(key, fresh: true, sent: true)
    XCTAssertEqual(table.idle().map(\.key), [key])
    XCTAssertEqual(table.idle(agent: "clara").map(\.key), [key])
    XCTAssertTrue(table.idle(agent: "otto").isEmpty)
    // A close is under way.
    let first = table.beginClose(key)
    XCTAssertNotNil(first)
    XCTAssertTrue(table.idle().isEmpty)
    table.dropIdle(key, pressedAt: clock)
    XCTAssertNotNil(table.record(key), "nothing is dropped under a close")
    XCTAssertNil(table.beginClose(key), "and the close has one taker")
    first.map { table.endClose($0, seen: true, closed: false, now: clock) }
    XCTAssertEqual(table.idle().count, 1)
    // A cause is written on it: it is left for its close.
    XCTAssertEqual(table.note(.stopped, kind: nil) { _ in true }, [key])
    XCTAssertTrue(table.idle().isEmpty)
    XCTAssertFalse(table.lookDue(now: clock))
    table.dropIdle(key, pressedAt: clock)
    XCTAssertNotNil(table.record(key), "whoever asks is still told what became of it")
    // It is closed. What is left is a note, and nothing closes a note.
    let second = table.beginClose(key)
    XCTAssertNotNil(second)
    second.map { table.endClose($0, seen: true, closed: true, now: clock) }
    XCTAssertNil(table.beginClose(key))
    XCTAssertTrue(table.note(.locked, kind: nil) { _ in true }.isEmpty)
    XCTAssertTrue(table.idle().isEmpty)
  }

  func testTheTableEndsNoRecordUnderAPressOrAfterOneThatWentOutSinceTheCloseBegan() throws {
    let table = Menus()
    let key = Menus.Key(lease: "L", item: "route")
    // A press is going out while the close finds the menu closed: it can bring the menu up yet.
    XCTAssertTrue(table.pressing(key, depth: 0, statusItem: false, hold: nil, agent: "clara", now: clock))
    XCTAssertEqual(table.note(.stopped, kind: nil) { _ in true }, [key])
    table.endClose(try XCTUnwrap(table.beginClose(key)), seen: false, closed: true, now: clock)
    XCTAssertEqual(table.record(key)?.live, true)
    XCTAssertEqual(table.record(key)?.closing, false)
    table.pressed(key, fresh: true, sent: true)
    // The item is pressed again while a close of its menu is at the app, and that press is over before the close.
    let taken = try XCTUnwrap(table.beginClose(key))
    XCTAssertFalse(table.pressing(key, depth: 0, statusItem: false, hold: nil, agent: "clara", now: clock.addingTimeInterval(1)),
                   "the record under a close is kept, cause and all")
    table.pressed(key, fresh: false, sent: true)
    table.endClose(taken, seen: true, closed: true, now: clock.addingTimeInterval(2))
    XCTAssertEqual(table.record(key)?.live, true, "the press since can have brought the menu up again")
    XCTAssertEqual(table.record(key)?.cause, .stopped)
    // The next close finds it closed with no press since: that is the end of it.
    table.endClose(try XCTUnwrap(table.beginClose(key)), seen: false, closed: true, now: clock.addingTimeInterval(3))
    XCTAssertEqual(table.record(key)?.live, false)
    XCTAssertEqual(table.record(key)?.seen, true, "what an earlier close saw is kept")
    // A press that set out before a close began, and was over while the close was still at the app.
    let view = Menus.Key(lease: "L", item: "view")
    func pressView() -> Bool { table.pressing(view, depth: 0, statusItem: false, hold: nil, agent: "clara", now: clock) }
    XCTAssertTrue(pressView())
    XCTAssertEqual(table.note(.stopped, kind: nil) { $0.key == view }, [view])
    let begun = try XCTUnwrap(table.beginClose(view))
    table.pressed(view, fresh: true, sent: true)
    table.endClose(begun, seen: false, closed: true, now: clock)
    XCTAssertEqual(table.record(view)?.live, true, "its press can have brought the menu up after the close's last look")
    // A record that was taken back and written anew while a close was at the app is not the one that close began with.
    let tools = Menus.Key(lease: "L", item: "tools")
    func pressTools() -> Bool { table.pressing(tools, depth: 0, statusItem: false, hold: nil, agent: "clara", now: clock) }
    XCTAssertTrue(pressTools())
    XCTAssertFalse(pressTools())
    table.pressed(tools, fresh: false, sent: false)
    XCTAssertEqual(table.note(.stopped, kind: nil) { $0.key == tools }, [tools])
    let old = try XCTUnwrap(table.beginClose(tools))
    table.pressed(tools, fresh: true, sent: false)
    XCTAssertNil(table.record(tools), "nothing of either press went out")
    XCTAssertTrue(pressTools())
    table.pressed(tools, fresh: true, sent: true)
    table.endClose(old, seen: false, closed: true, now: clock)
    XCTAssertEqual(table.record(tools)?.live, true, "that close began before this record was written")
  }

  func testTheTableKeepsACauseThroughAPressOfTheSameItemUntilItsCloseHasRunAndFailed() throws {
    let table = Menus()
    let key = Menus.Key(lease: "L", item: "route")
    func press(_ hold: String? = nil) -> Bool { table.pressing(key, depth: 0, statusItem: false, hold: hold, agent: "clara", now: clock) }
    XCTAssertTrue(press())
    table.pressed(key, fresh: true, sent: true)
    table.sawOpen(key)
    // A cause is written down and its close is owed. A press of the item joins the record, and the cause stays.
    XCTAssertEqual(table.note(.userInput, kind: "key") { _ in true }, [key])
    XCTAssertFalse(press())
    XCTAssertEqual(table.record(key)?.cause, .userInput, "the close has not begun")
    // The close runs while that press is going out and finds the menu closed. The record stays for the act to close.
    table.endClose(try XCTUnwrap(table.beginClose(key)), seen: true, closed: true, now: clock)
    XCTAssertEqual(table.record(key)?.live, true)
    // Another press of the item while the first is still going out: the cause stays for both.
    XCTAssertFalse(press())
    XCTAssertEqual(table.record(key)?.cause, .userInput, "an act is still to close the menu as it ends")
    table.pressed(key, fresh: false, sent: true)
    table.pressed(key, fresh: false, sent: true)
    // A close that ran and left the menu up. The cause is over, and the next press opens the menu anew.
    table.endClose(try XCTUnwrap(table.beginClose(key)), seen: true, closed: false, now: clock)
    XCTAssertEqual(table.record(key)?.cause, .userInput)
    XCTAssertFalse(press("F"), "the record is not written over")
    let anew = try XCTUnwrap(table.record(key))
    XCTAssertNil(anew.cause)
    XCTAssertFalse(anew.seen, "what was seen was the menu from before")
    XCTAssertEqual(anew.hold, "F", "the hold of the latest press")
    // Nothing of that press went out. The menu from before may still be up, so it stays on the record.
    table.pressed(key, fresh: false, sent: false)
    XCTAssertEqual(table.record(key)?.live, true)
    XCTAssertFalse(press())
    XCTAssertEqual(table.record(key)?.hold, "F", "a press under no hold takes none away")
    table.pressed(key, fresh: false, sent: true)
    // A cause that is to be tried again is owed its close as a new one is.
    XCTAssertEqual(table.note(.locked, kind: nil) { _ in true }, [key])
    table.endClose(try XCTUnwrap(table.beginClose(key)), seen: false, closed: false, now: clock)
    XCTAssertEqual(table.note(nil, kind: nil) { $0.cause == .locked }, [key])
    XCTAssertFalse(press())
    XCTAssertEqual(table.record(key)?.cause, .locked, "the close at the unlock has not begun")
    // A cause that comes while a close is under way is served by that close: nothing is owed after it.
    let view = Menus.Key(lease: "L", item: "view")
    XCTAssertTrue(table.pressing(view, depth: 0, statusItem: false, hold: nil, agent: "clara", now: clock))
    table.pressed(view, fresh: true, sent: true)
    XCTAssertEqual(table.note(.stopped, kind: nil) { $0.key == view }, [view])
    let under = try XCTUnwrap(table.beginClose(view))
    XCTAssertEqual(table.note(.userInput, kind: "key") { $0.key == view }, [view])
    XCTAssertNil(table.beginClose(view), "one close at a time")
    table.endClose(under, seen: true, closed: false, now: clock)
    XCTAssertFalse(table.pressing(view, depth: 0, statusItem: false, hold: nil, agent: "clara", now: clock))
    XCTAssertNil(table.record(view)?.cause, "the close that was owed has run")
  }

  func testTheTableKeepsARecordWhileAnotherActIsPressingTheItem() {
    let table = Menus()
    let key = Menus.Key(lease: "L", item: "route")
    XCTAssertTrue(table.pressing(key, depth: 0, statusItem: false, hold: nil, agent: "clara", now: clock))
    XCTAssertFalse(table.pressing(key, depth: 0, statusItem: false, hold: nil, agent: "clara", now: clock))
    // The act that wrote it sent nothing. The other one is still pressing.
    table.pressed(key, fresh: true, sent: false)
    XCTAssertEqual(table.record(key)?.pressing, 1)
    table.dropIdle(key, pressedAt: clock)
    XCTAssertNotNil(table.record(key), "nothing is dropped under a press")
    table.pressed(key, fresh: false, sent: true)
    XCTAssertEqual(table.record(key)?.pressing, 0)
    // Another act pressed the item, and its press went out and is over. The act that wrote the record sent nothing.
    let view = Menus.Key(lease: "L", item: "view")
    XCTAssertTrue(table.pressing(view, depth: 0, statusItem: false, hold: nil, agent: "clara", now: clock))
    XCTAssertFalse(table.pressing(view, depth: 0, statusItem: false, hold: nil, agent: "clara", now: clock))
    table.pressed(view, fresh: false, sent: true)
    table.pressed(view, fresh: true, sent: false)
    XCTAssertNotNil(table.record(view), "the other act's press can have opened the menu")
  }
}
