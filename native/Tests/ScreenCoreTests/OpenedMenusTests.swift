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
/// an item with a menu under it opens that menu, and the menus above the item with it where they are shut. A
/// press on an item of the menu bar closes the other menus of its app first, a press on a command closes every
/// menu of its app, and a cancel closes the menu it is sent to with the menus under it.
///
/// What a cancel sent to a submenu does to the menus above it was not seen on a Mac. So the tests that send one
/// run under both models of it: the menus above stay up, or they go along (`cancelTakesTheChain`). What the helper
/// answers has to be true under either.
///
/// What the runner hands to a worker is kept, and a test runs it when a worker would.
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

  /// A press on an item with a menu under it brings nothing up: what it opens comes up later, when a test opens
  /// it.
  var opensLate = false
  /// A press on an item of a menu brings the menus above it up and leaves the one under it closed.
  var submenuStaysShut = false
  /// The menu itself answers its cancel and stays up. A cancel sent to one of its items closes it.
  var menuIgnoresCancel = false
  /// A cancel sent to a submenu closes the menus above it as well, up to the one under its item of the menu bar.
  /// Off, it closes the submenu and what is under it, and the menus above stay up.
  var cancelTakesTheChain = false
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
  /// The menus above an item, from the one it stands in up to the one under its item of the menu bar.
  private func menus(above e: String) -> [String] {
    var found: [String] = [], current = e
    while let parent = mac.parents[current] {
      if mac.nodes[parent]?.role == "AXMenu" { found.append(parent) }
      current = parent
    }
    return found
  }
  /// The menu under the item of the menu bar that `menu` hangs from, or `menu` itself where it hangs from none.
  private func outermost(_ menu: String) -> String {
    var top = menu, current = menu
    while let parent = mac.parents[current] {
      if mac.nodes[parent]?.role == "AXMenuBarItem" { return top }
      if mac.nodes[parent]?.role == "AXMenu" { top = parent }
      current = parent
    }
    return menu
  }

  private func pressed(_ e: String) {
    guard let under = menu(under: e) else {
      // A command: choosing it closes the menus of its app.
      if mac.nodes[e]?.role == "AXMenuItem" { menus(besides: e).forEach(shut) }
      return
    }
    duringPress?()
    if mac.nodes[e]?.role == "AXMenuBarItem" { menus(besides: e).forEach(shut) }
    else if !opensLate {
      // An item of a shut menu: the menus above it come up with its own, in place of the app's other menus.
      let above = menus(above: e)
      if let top = above.last, !isUp(top) { menus(besides: e).forEach(shut) }
      above.forEach(open)
    }
    if !opensLate, !submenuStaysShut { open(under) }
  }

  private func cancelled(_ e: String) {
    beforeCancel?()
    guard (mac.performResults["AXCancel"] ?? mac.axResult) == .ok else { return }
    if mac.nodes[e]?.role == "AXMenu" { if !menuIgnoresCancel { shut(cancelTakesTheChain ? outermost(e) : e) } }
    else if let above = mac.parents[e], mac.nodes[above]?.role == "AXMenu" { shut(cancelTakesTheChain ? outermost(above) : above) }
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
  /// Runs a scene under both models of what a submenu's cancel does to the menus above it, each from a fresh
  /// start. The scene is told which model it runs under: true where the cancel takes the menus above along.
  private func underBothModels(_ scene: (Bool) throws -> Void) rethrows {
    for chain in [false, true] {
      clock = Date(timeIntervalSince1970: 2_000_000)
      setUp()
      handed = []
      opensLate = false; submenuStaysShut = false; menuIgnoresCancel = false; duringPress = nil; beforeCancel = nil
      cancelTakesTheChain = chain
      try scene(chain)
    }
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
    // An item of that menu with a menu under it. The menu it stands in is on this agent's record, so the press is
    // written there: one record holds the whole of what the agent has open under the item of the bar.
    try act(.click, "export")
    XCTAssertNil(record("export"))
    XCTAssertEqual(runner.openedMenus.live().map(\.key.item), ["route"])
    XCTAssertEqual(record("route")?.pressing, 0)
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
      let written = try runner.menuOpening("route", mac.nodes["route"], other, mac.windows[7]!, lease)
      XCTAssertNil(written, op.rawValue)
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

  // MARK: An item of a menu with a menu under it

  func testAnItemPressedInAShutMenuIsWrittenDownAsItsItemOfTheMenuBar() throws {
    try underBothModels { chain in
      // The item is pressed by its ref while the menu it stands in is shut, as a path does that finds it listed.
      try act(.press, "export")
      XCTAssertTrue(isUp("routeMenu"), "the press brought the menu above it up as well")
      XCTAssertTrue(isUp("exportMenu"))
      XCTAssertNil(record("export"))
      let r = try XCTUnwrap(record("route"), "written down as the outermost menu the press brought up")
      XCTAssertEqual(r.depth, 0)
      XCTAssertTrue(r.seen)
      stop(); work()
      XCTAssertEqual(cancels, ["perform routeMenu AXCancel"], "\(chain)")
      XCTAssertFalse(isUp("routeMenu"), "\(chain)")
      XCTAssertFalse(isUp("exportMenu"))
      let reply = told()
      XCTAssertEqual(reply["closed"] as? Bool, true)
      XCTAssertEqual(reply["cause"] as? String, "stopped")
      // A client that asks gets the same close.
      leases.arm()
      try second(clara, lease: "L", window: 7)
      mac.log = []
      try act(.press, "export")
      let asked = told()
      XCTAssertEqual(cancels, ["perform routeMenu AXCancel"], "\(chain)")
      XCTAssertFalse(isUp("routeMenu"), "\(chain)")
      XCTAssertEqual(asked["seen"] as? Bool, true)
      XCTAssertEqual(asked["closed"] as? Bool, true)
      XCTAssertNil(asked["cause"])
    }
  }

  func testTheMenuAboveIsClosedWhereTheMenuUnderTheItemNeverCameUp() throws {
    try underBothModels { chain in
      submenuStaysShut = true
      try act(.press, "export")
      XCTAssertTrue(isUp("routeMenu"))
      XCTAssertFalse(isUp("exportMenu"))
      stop(); work()
      XCTAssertEqual(cancels, ["perform routeMenu AXCancel"], "the menu that came up is closed, with no cancel for the one that did not: \(chain)")
      XCTAssertFalse(isUp("routeMenu"))
      XCTAssertEqual(told()["closed"] as? Bool, true)
    }
  }

  func testACauseBetweenThePressAndItsMenusIsWaitedOut() throws {
    try underBothModels { chain in
      // The act has answered and nothing is up yet: what its press opens comes up a moment later.
      opensLate = true
      try act(.press, "export")
      XCTAssertFalse(isUp("routeMenu"))
      XCTAssertEqual(record("route")?.seen, false)
      stop()
      var looks = 0
      mac.onPause = { [unowned self] in looks += 1; if looks == 3 { open("routeMenu"); open("exportMenu") } }
      let before = mac.paused.count
      work()
      XCTAssertEqual(Array(mac.paused.dropFirst(before).prefix(3)), [0.1, 0.1, 0.1], "the menus are given their time to come up")
      XCTAssertEqual(cancels, ["perform routeMenu AXCancel"], "\(chain)")
      XCTAssertFalse(isUp("routeMenu"), "\(chain)")
      XCTAssertFalse(isUp("exportMenu"))
      let reply = told()
      XCTAssertEqual(reply["seen"] as? Bool, true)
      XCTAssertEqual(reply["closed"] as? Bool, true)
    }
  }

  func testAnItemPressedInAMenuOnTheAgentsRecordIsWrittenOnThatRecord() throws {
    try underBothModels { chain in
      try act(.press, "route")
      try act(.press, "export")
      XCTAssertNil(record("export"), "one record for the whole of it")
      XCTAssertEqual(runner.openedMenus.live().map(\.key.item), ["route"])
      XCTAssertTrue(isUp("exportMenu"))
      stop(); work()
      XCTAssertEqual(cancels, ["perform routeMenu AXCancel"], "\(chain)")
      XCTAssertFalse(isUp("routeMenu"))
      XCTAssertFalse(isUp("exportMenu"))
      XCTAssertEqual(told()["closed"] as? Bool, true)
      // Under another lease of the same agent the press is written on the same item. The menu above it is the
      // agent's own whichever lease opened it, and the end of either lease closes the whole of it.
      leases.arm()
      try second(clara, lease: "L", window: 7)
      mac.windows[9] = WindowInfo(id: 9, pid: 200, bundle: "com.example.timetable", app: "Timetable", title: "Fares",
                                  frame: CGRect(x: 120, y: 140, width: 600, height: 400))
      try second(clara, lease: "L2", window: 9)
      mac.log = []
      try act(.press, "route")
      try act(.press, "export", lease: "L2", window: 9)
      XCTAssertNil(record("export", lease: "L2"))
      XCTAssertEqual(record("route", lease: "L2")?.depth, 0)
      runner.menusLeaseEnded(try XCTUnwrap(leases.clear("L2"))); work()
      XCTAssertEqual(cancels, ["perform routeMenu AXCancel"], "\(chain)")
      XCTAssertFalse(isUp("routeMenu"))
    }
  }

  func testACauseThatClosesTheAgentsMenuWhileAPressInItIsGoingOutLeavesNothingUp() throws {
    try underBothModels { chain in
      try act(.press, "route")
      duringPress = { [unowned self] in
        // The person's key comes inside the press. Its worker closes the menu that is up, and the press then
        // brings that menu up again with the one under the item.
        runner.menusPersonActed(kind: "key"); work()
        XCTAssertFalse(isUp("routeMenu"))
      }
      XCTAssertEqual(try act(.press, "export")["input_sent"] as? Bool, true)
      XCTAssertFalse(isUp("routeMenu"), "the act closed what its press brought up again: \(chain)")
      XCTAssertFalse(isUp("exportMenu"))
      XCTAssertEqual(cancels, ["perform routeMenu AXCancel", "perform routeMenu AXCancel"])
      let reply = told()
      XCTAssertEqual(reply["cause"] as? String, "user_input")
      XCTAssertEqual(reply["closed"] as? Bool, true)
    }
  }

  func testAnItemPressedInAMenuThatIsNotTheAgentsIsWrittenDownAlone() throws {
    try underBothModels { chain in
      // The person has the Route menu open, and the agent presses Export in it.
      open("routeMenu")
      try act(.press, "export")
      XCTAssertNil(record("route"), "the menu above was up before the press: it is not the act's")
      XCTAssertEqual(record("export")?.depth, 1)
      stop(); work()
      XCTAssertEqual(cancels, ["perform exportMenu AXCancel"], "only what the press brought up is cancelled")
      XCTAssertFalse(isUp("exportMenu"))
      XCTAssertEqual(isUp("routeMenu"), !chain, "what that cancel does to the menu above is the system's to say")
      XCTAssertEqual(told()["closed"] as? Bool, true, "said of the menu under the item, which was read")
      // Another agent has it open, on a record of its own.
      leases.arm()
      try second(clara, lease: "L", window: 7)
      mac.windows[9] = WindowInfo(id: 9, pid: 200, bundle: "com.example.timetable", app: "Timetable", title: "Fares",
                                  frame: CGRect(x: 120, y: 140, width: 600, height: 400))
      try second(otto, lease: "O", window: 9)
      shut("routeMenu")
      mac.log = []
      try act(.press, "route", lease: "O", window: 9)
      try act(.press, "export")
      XCTAssertEqual(record("export")?.depth, 1)
      runner.menusStopped(agent: "clara"); work()
      XCTAssertEqual(cancels, ["perform exportMenu AXCancel"])
      let theirs = try XCTUnwrap(record("route", lease: "O"), "the other agent's record is as it was")
      XCTAssertNil(theirs.cause)
      XCTAssertEqual(isUp("routeMenu"), !chain)
    }
  }

  func testAnItemTwoMenusDownIsWrittenDownAsTheOutermostMenuItsPressBringsUp() throws {
    try underBothModels { chain in
      add("formats", "AXMenuItem", "Formats", under: "exportMenu")
      add("formatsMenu", "AXMenu", under: "formats", actions: ["AXCancel"])
      add("plain", "AXMenuItem", "Plain", under: "formatsMenu")
      // Every menu above it is shut: the press brings all three up, and the record is the item of the bar.
      try act(.press, "formats")
      XCTAssertTrue(isUp("routeMenu") && isUp("exportMenu") && isUp("formatsMenu"))
      XCTAssertEqual(runner.openedMenus.live().map(\.key.item), ["route"])
      stop(); work()
      XCTAssertEqual(cancels, ["perform routeMenu AXCancel"], "\(chain)")
      XCTAssertFalse(isUp("routeMenu") || isUp("exportMenu") || isUp("formatsMenu"))
      _ = told()
      // The person has the Route menu open, and Export in it is shut. The press brings up Export's menu and the
      // one under the item, and the record is Export: the outermost of the two.
      leases.arm()
      try second(clara, lease: "L", window: 7)
      mac.log = []
      open("routeMenu")
      try act(.press, "formats")
      XCTAssertNil(record("route"))
      XCTAssertNil(record("formats"))
      XCTAssertEqual(record("export")?.depth, 1)
      // A press further down in what the agent has open is written on the same record.
      try act(.press, "formats")
      XCTAssertEqual(runner.openedMenus.live().map(\.key.item), ["export"])
      stop(); work()
      XCTAssertEqual(cancels, ["perform exportMenu AXCancel"], "\(chain)")
      XCTAssertFalse(isUp("exportMenu") || isUp("formatsMenu"))
      XCTAssertEqual(isUp("routeMenu"), !chain)
    }
  }

  func testAPressWhoseMenusTheAppDoesNotSayIsRefusedWithNothingSent() throws {
    func refused(_ why: String, line: UInt = #line) {
      mac.log = []
      let e = error { try self.act(.press, "export") }
      XCTAssertEqual(e?.code, .timeout, why, line: line)
      XCTAssertEqual(e?.retryable, true, why, line: line)
      XCTAssertEqual(e?.extra["reason"] as? String, "menu_unread", why, line: line)
      XCTAssertEqual(e?.extra["input_sent"] as? Bool, false, why, line: line)
      XCTAssertFalse(mac.log.contains { $0.hasPrefix("perform ") }, why, line: line)
      XCTAssertTrue(runner.openedMenus.live().isEmpty, why, line: line)
    }
    // The menu the item stands in does not say where it is: open or shut cannot be told.
    mac.nodes["routeMenu"]?.frame = nil
    refused("a menu above that does not say where it is")
    mac.nodes["routeMenu"]?.frame = .zero
    // The item does not say what it hangs from.
    mac.parents["export"] = nil
    refused("an item that names nothing above it")
    // The item hangs from an item of the menu bar with no menu between them: which menu it stands in was not said.
    mac.parents["export"] = "route"
    refused("an item that stands in no menu")
    mac.parents["export"] = "routeMenu"
    // What is under the item does not answer. A command has nothing under it, and that was not said.
    let exportMenu = mac.nodes["exportMenu"]
    mac.nodes["exportMenu"] = nil
    refused("a thing under the item that does not answer")
    mac.nodes["exportMenu"] = exportMenu
    // The words name the app and the way on, and they name the item that was asked for and no other.
    mac.nodes["routeMenu"]?.frame = nil
    let words = error { try self.act(.press, "export") }?.detail ?? ""
    XCTAssertTrue(words.contains("(menuItem \"Export\") may open a menu, and Timetable did not say"), words)
    XCTAssertTrue(words.hasSuffix("nothing was pressed. The app may be busy: send the call again"), words)
    mac.nodes["routeMenu"]?.frame = .zero
    // Asked of the writer itself, where the act's own checks do not come first: a menu above that does not
    // answer, and an item that does not say what is under it.
    let lease = try XCTUnwrap(leases.all.first { $0.id == "L" })
    var press = ActRequest(op: .press, window: 7); press.lease = "L"; press.target = .ref(runner.refs.ref(for: "export", window: 7))
    let export = try XCTUnwrap(mac.nodes["export"]), routeMenu = mac.nodes["routeMenu"]
    mac.nodes["routeMenu"] = nil
    XCTAssertEqual(error { try self.runner.menuOpening("export", export, press, self.mac.windows[7]!, lease) as Any }?.extra["reason"] as? String, "menu_unread")
    mac.nodes["routeMenu"] = routeMenu
    mac.nodes["export"] = nil
    XCTAssertEqual(error { try self.runner.menuOpening("export", export, press, self.mac.windows[7]!, lease) as Any }?.extra["reason"] as? String, "menu_unread")
    mac.nodes["export"] = export
    XCTAssertTrue(runner.openedMenus.live().isEmpty)
    // The app answers again: the same call goes through, and its menus are written down.
    try act(.press, "export")
    XCTAssertNotNil(record("route"))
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
    // The screen locks before the stop's worker has started.
    runner.menusScreenLocked(true)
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
    clock += MenuClosing.retryEvery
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

  func testOneCloseOfAMenuAtATime() throws {
    try act(.press, "route")
    var again = true
    beforeCancel = { [unowned self] in
      guard again else { return }
      again = false
      // A second cause comes while the first close is at the app: its worker finds the close taken.
      runner.menusScreenLocked(true); work()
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

  func testAMenuOnItsWayUpIsWaitedForWhateverTheMenuAboveItReads() throws {
    try underBothModels { chain in
      // The person has the Route menu open and the agent presses Export in it. Nothing has come up yet when the
      // person closes their menu.
      open("routeMenu")
      opensLate = true
      try act(.press, "export")
      XCTAssertEqual(record("export")?.seen, false)
      shut("routeMenu")
      stop()
      // A press on an item of a shut menu brings the menus above it up as well. So the press can still bring its
      // menu up, and the close waits for it as it does anywhere.
      var looks = 0
      mac.onPause = { [unowned self] in looks += 1; if looks == 3 { open("routeMenu"); open("exportMenu") } }
      let before = mac.paused.count
      work()
      XCTAssertEqual(Array(mac.paused.dropFirst(before).prefix(3)), [0.1, 0.1, 0.1])
      XCTAssertEqual(cancels, ["perform exportMenu AXCancel"])
      XCTAssertFalse(isUp("exportMenu"))
      // The menu above read open before the press and came up again with it, so it is on no record. That is the
      // race this unit leaves, and what the cancel under it does to it is the system's to say.
      XCTAssertEqual(isUp("routeMenu"), !chain)
    }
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
    let taken = try XCTUnwrap(runner.openedMenus.beginClose(key, now: clock))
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

  /// The app answers for an element and not for what is under it: the read of its children gets no answer.
  private func silence(_ e: String) { mac.liveReadOverride[e] = mac.nodes[e].map(ElementRead.ok); mac.nodes[e] = nil }
  /// It answers again.
  private func answer(_ e: String) {
    if case .ok(let info)? = mac.liveReadOverride[e] { mac.nodes[e] = info }
    mac.liveReadOverride[e] = nil
  }

  func testAnUnansweredReadOfWhatIsUnderAnItemIsNotAClosedMenu() throws {
    // A status item, where a menu is under the item only while it is up: no answer is not "nothing there".
    mac.windows[30] = WindowInfo(id: 30, pid: 439, bundle: "", app: "Window Server", title: "Menubar",
                                 frame: CGRect(x: 0, y: 0, width: 3008, height: 30), systemChrome: true)
    mac.chrome = [30]
    try second(clara, lease: "M", window: 30)
    mac.nodes["tide"] = NodeInfo(role: "AXMenuBarItem", subrole: "AXMenuExtra", label: "Tide clock", actions: ["AXPress"],
                                 frame: CGRect(x: 2800, y: 0, width: 22, height: 30))
    add("tideMenu", "AXMenu", under: "tide", actions: ["AXCancel"])
    try act(.press, "tide", lease: "M", window: 30)
    XCTAssertEqual(record("tide", lease: "M")?.statusItem, true)
    silence("tide")
    runner.menusStopped(agent: "clara"); work()
    XCTAssertTrue(cancels.isEmpty, "there is nothing to send the cancel to")
    XCTAssertEqual(record("tide", lease: "M")?.live, true, "and nothing says that the menu is closed")
    XCTAssertEqual(told("M")["closed"] as? Bool, false)
    answer("tide")
    XCTAssertEqual(told("M")["closed"] as? Bool, true, "it answers again: whoever asks gets it closed")
    XCTAssertEqual(cancels, ["perform tideMenu AXCancel"])
    // An item of a menu, which can have become a command: the same.
    mac.log = []
    open("routeMenu")   // the person's
    try act(.press, "export")
    XCTAssertEqual(record("export")?.depth, 1)
    silence("export")
    runner.menusStopped(agent: "clara"); work()
    XCTAssertTrue(cancels.isEmpty)
    XCTAssertEqual(told()["closed"] as? Bool, false)
    answer("export")
    // The thing under it does not answer: whether it is a menu was not said.
    let exportMenu = mac.nodes["exportMenu"]
    mac.nodes["exportMenu"] = nil
    XCTAssertEqual(told()["closed"] as? Bool, false)
    XCTAssertTrue(cancels.isEmpty)
    mac.nodes["exportMenu"] = exportMenu
    XCTAssertEqual(told()["closed"] as? Bool, true)
    XCTAssertEqual(cancels, ["perform exportMenu AXCancel"])
    // A look after an act of the agent leaves such a record where it is, too.
    try act(.press, "view")
    silence("view")
    shut("viewMenu")
    try act(.press, "ok")
    XCTAssertNotNil(record("view"), "not known is not closed")
    answer("view")
    try act(.press, "ok")
    XCTAssertNil(record("view"))
  }

  // MARK: A record that a close could not end

  func testAMenuThatNeverSaysWhereItIsIsTriedForTenSecondsAndNoLonger() throws {
    try act(.press, "route")
    // It does not say where it is, and its cancel changes nothing.
    mac.nodes["routeMenu"]?.frame = nil
    mac.onPerform = nil
    // The lease ends: the first close, which fails.
    runner.menusLeaseEnded(try XCTUnwrap(leases.clear("L"))); work()
    XCTAssertEqual(cancels.count, 1)
    // The person types, clicks and scrolls four times a second, for a minute.
    var workers = 0
    for i in 1...240 {
      clock += 0.25
      runner.menusPersonActed(kind: ["key", "click", "scroll"][i % 3])
      workers += handed.count
      work()
    }
    XCTAssertEqual(cancels.count, 10, "one try a second, for ten seconds from the first close that failed")
    XCTAssertEqual(workers, 9, "and a worker only for a try")
    XCTAssertEqual(record("route")?.unclosed, true)
    XCTAssertEqual(told()["released"] as? Bool, false, "what became of it was kept ten seconds, and that was a while ago")
  }

  func testABarItemWithNothingUnderItKeepsNoWorkerForEveryInput() throws {
    try act(.press, "route")
    mac.parents["routeMenu"] = nil   // the app does not say what is under the item
    stop(); work()
    var workers = 0
    for _ in 1...39 { clock += 0.25; runner.menusPersonActed(kind: "key"); workers += handed.count; work() }
    XCTAssertEqual(workers, 9, "a worker a second at the most")
    XCTAssertEqual(record("route")?.live, true)
    // Ten seconds after the first close that failed, the record ends: no worker, at this input or at any later.
    clock += 0.25
    runner.menusPersonActed(kind: "key")
    XCTAssertTrue(handed.isEmpty)
    XCTAssertEqual(record("route")?.live, false)
    // Whoever asks is told once that it is not closed, and why the helper had set out to close it.
    let reply = told()
    XCTAssertEqual(reply["released"] as? Bool, true)
    XCTAssertEqual(reply["closed"] as? Bool, false)
    XCTAssertEqual(reply["cause"] as? String, "stopped")
    XCTAssertEqual(told()["released"] as? Bool, false)
    XCTAssertTrue(cancels.isEmpty, "there was never anything to send a cancel to")
  }

  func testAMenuThePersonOpensAtThatPlaceAfterTheRecordEndedGetsNoCancel() throws {
    let comes: [(String, () throws -> Void)] = [
      ("the person's key", { self.runner.menusPersonActed(kind: "key") }),
      ("the person's click", { self.runner.menusPersonActed(kind: "click") }),
      ("a stop", { self.stop() }),
      ("the end of the hold the agent had", { self.runner.menusLeaseEnded(try XCTUnwrap(self.leases.clear("F"))) }),
      ("the screen locking", { self.runner.menusScreenLocked(true) }),
      ("an unlock", { self.runner.menusScreenLocked(false) }),
      ("a client that asks", { XCTAssertEqual(self.told()["released"] as? Bool, false, "nothing is left to tell") }),
    ]
    for (what, come) in comes {
      clock = Date(timeIntervalSince1970: 2_000_000)
      setUp()
      handed = []
      try second(clara, lease: "F", window: nil)
      try act(.press, "route")
      // The app does not answer the cancel as the lease ends, and nothing asks after the menu again.
      mac.performResults["AXCancel"] = .failed("the app did not answer")
      runner.menusLeaseEnded(try XCTUnwrap(leases.clear("L"))); work()
      XCTAssertEqual(record("route")?.live, true, what)
      mac.performResults = [:]
      // An hour later that menu is long gone, and the person has opened the menu at that place themselves.
      clock += 3600
      shut("routeMenu"); open("routeMenu")
      mac.log = []
      try come()
      work()
      XCTAssertTrue(cancels.isEmpty, what)
      XCTAssertTrue(isUp("routeMenu"), what)
      XCTAssertNotEqual(record("route")?.live, true, what)
    }
  }

  func testACloseThatBeginsAfterTheTimeIsOverSendsNothing() throws {
    try act(.press, "route")
    mac.performResults["AXCancel"] = .failed("the app did not answer")
    stop(); work()
    mac.performResults = [:]
    mac.log = []
    // The person's key, a moment before the time is over: a worker is handed the close, and starts after it.
    clock += MenuClosing.retryFor - 0.5
    runner.menusPersonActed(kind: "key")
    XCTAssertEqual(handed.count, 1)
    clock += 1
    work()
    XCTAssertTrue(cancels.isEmpty)
    XCTAssertTrue(isUp("routeMenu"))
    let ended = try XCTUnwrap(record("route"))
    XCTAssertFalse(ended.live)
    XCTAssertEqual(ended.endedAt, clock - 0.5, "it ended when its time was over")
    let reply = told()
    XCTAssertEqual(reply["closed"] as? Bool, false)
    XCTAssertEqual(reply["cause"] as? String, "stopped")
  }

  func testACloseThatIsUnderWayWhenTheTimeRunsOutSendsNoFurtherCancel() throws {
    try act(.press, "route")
    mac.performResults["AXCancel"] = .failed("the app did not answer")
    stop(); work()
    mac.performResults = [:]
    mac.log = []
    // A try that begins a quarter of a second before the time is over. The menu answers its cancel and stays up,
    // and by the time an item of it would be cancelled the time is over.
    menuIgnoresCancel = true
    clock += MenuClosing.retryFor - 0.25
    mac.onPause = { [unowned self] in clock += 0.125 }
    runner.menusPersonActed(kind: "key"); work()
    XCTAssertEqual(cancels, ["perform routeMenu AXCancel"], "the cancel that went out in time, and none after it")
    XCTAssertTrue(isUp("routeMenu"))
    XCTAssertEqual(record("route")?.live, false, "the end of that close is the end of the record")
    XCTAssertEqual(record("route")?.unclosed, true)
  }

  func testACloseWhoseWaitForTheMenuOutlastsTheTimeSendsNothing() throws {
    // The press has brought nothing up yet, and the app does not say where the menu is: the close at the end of the
    // lease sends its cancel, and nothing says that the menu is closed.
    opensLate = true
    try act(.press, "route")
    mac.nodes["routeMenu"]?.frame = nil
    mac.onPerform = nil
    runner.menusLeaseEnded(try XCTUnwrap(leases.clear("L"))); work()
    XCTAssertEqual(cancels.count, 1)
    // The menu reads closed now and was never seen open. A stop half a second on begins a close in time, and that
    // close waits for the menu to come up. The Mac sleeps over the wait, and what is up after it is the person's.
    mac.nodes["routeMenu"]?.frame = .zero
    mac.log = []
    clock += 0.5
    mac.onPause = { [unowned self] in clock += 3600; open("routeMenu") }
    stop(); work()
    XCTAssertTrue(cancels.isEmpty, "the close asks right before its cancel, and the time was over by then")
    XCTAssertTrue(isUp("routeMenu"))
    XCTAssertEqual(record("route")?.unclosed, true)
  }

  func testAPressOfTheItemStartsTheTimeAnew() throws {
    try act(.press, "route")
    mac.performResults["AXCancel"] = .failed("the app did not answer")
    runner.menusPersonActed(kind: "key"); work()
    mac.performResults = [:]
    // Nine seconds later the agent presses the item again: the menu is its own once more.
    clock += MenuClosing.retryFor - 1
    try act(.press, "route")
    XCTAssertNil(record("route")?.cause)
    mac.log = []
    // Two seconds on, the person's key closes it. The time that ran for the menu before does not count.
    clock += 2
    runner.menusPersonActed(kind: "key"); work()
    XCTAssertEqual(cancels, ["perform routeMenu AXCancel"])
    XCTAssertFalse(isUp("routeMenu"))
    _ = told()
    // Nor does the wait between two tries, which is for a menu with a cause on it: one that a press brought up
    // anew has none, and is closed at the person's next key.
    try act(.press, "route")
    mac.performResults["AXCancel"] = .failed("the app did not answer")
    runner.menusPersonActed(kind: "key"); work()
    mac.performResults = [:]
    clock += 0.5
    try act(.press, "route")
    mac.log = []
    clock += 0.25
    runner.menusPersonActed(kind: "key"); work()
    XCTAssertEqual(cancels, ["perform routeMenu AXCancel"])
    XCTAssertFalse(isUp("routeMenu"))
  }

  func testNoTimeRunsUnderALockAndTheUnlockTriesAgain() throws {
    try second(otto, lease: "O", window: 8)
    try act(.press, "route")
    try act(.press, "tools", lease: "O", window: 8)
    // The ledger's menu would not close for a stop, two seconds before the screen locked.
    mac.performResults["AXCancel"] = .failed("the app did not answer")
    runner.menusStopped(agent: "otto"); work()
    XCTAssertEqual(record("tools", lease: "O")?.cause, .stopped)
    clock += 2
    mac.locked = true
    runner.menusScreenLocked(true); work()
    XCTAssertTrue(isUp("routeMenu") && isUp("toolsMenu"), "neither app answers under the lock")
    // An hour under the lock. The person's key there is for the lock screen and is no cause, and a lease that
    // ends there tries its close and gives nothing up.
    clock += 3600
    runner.menusPersonActed(kind: "key")
    XCTAssertTrue(handed.isEmpty)
    runner.menusLeaseEnded(try XCTUnwrap(leases.clear("L"))); work()
    XCTAssertEqual(record("route")?.live, true)
    XCTAssertEqual(record("tools", lease: "O")?.live, true)
    // The unlock: the apps answer again, and both menus are closed, whichever cause was written on them first.
    mac.locked = false
    mac.performResults = [:]
    mac.log = []
    runner.menusScreenLocked(false); work()
    XCTAssertEqual(Set(cancels), ["perform routeMenu AXCancel", "perform toolsMenu AXCancel"])
    XCTAssertFalse(isUp("routeMenu") || isUp("toolsMenu"))
    XCTAssertEqual(told()["cause"] as? String, "locked")
    XCTAssertEqual(told("O")["cause"] as? String, "stopped")
    // A close that fails once the screen is unlocked has its ten seconds from there.
    try second(clara, lease: "L", window: 7)
    try act(.press, "route")
    mac.locked = true
    mac.performResults["AXCancel"] = .failed("the app did not answer")
    runner.menusScreenLocked(true); work()
    clock += 3600
    mac.locked = false
    runner.menusScreenLocked(false); work()
    XCTAssertEqual(record("route")?.live, true)
    clock += MenuClosing.retryFor
    runner.menusPersonActed(kind: "key")
    XCTAssertTrue(handed.isEmpty)
    XCTAssertEqual(record("route")?.unclosed, true)
  }

  func testThePersonsInputAsksForNoSecondCloseWhileOneIsOwedOrUnderWay() throws {
    try act(.press, "route")
    // Three keys before the worker has started: one worker.
    for _ in 0..<3 { runner.menusPersonActed(kind: "key") }
    XCTAssertEqual(handed.count, 1)
    // A click while its close is at the app, a second after that close began: no other.
    var during = 0
    beforeCancel = { [unowned self] in clock += MenuClosing.retryEvery; runner.menusPersonActed(kind: "click"); during += handed.count }
    work()
    XCTAssertEqual(during, 0)
    XCTAssertEqual(cancels, ["perform routeMenu AXCancel"])
    XCTAssertEqual(told()["kind"] as? String, "key", "what came first")
    // A close that a client asked for has no cause on it. The person's key while it is at the app is written down
    // all the same: it may have gone into the menu, and the client is told so.
    try act(.press, "route")
    beforeCancel = { [unowned self] in runner.menusPersonActed(kind: "key") }
    let asked = told()
    XCTAssertEqual(asked["cause"] as? String, "user_input")
    XCTAssertEqual(asked["kind"] as? String, "key")
    XCTAssertEqual(asked["closed"] as? Bool, true)
    XCTAssertEqual(handed.count, 1, "one worker, which finds the menu closed")
    work()
    XCTAssertEqual(cancels.count, 2)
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
    let taken = try XCTUnwrap(runner.openedMenus.beginClose(key, now: clock), "a worker has taken the close")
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
    XCTAssertNotNil(runner.openedMenus.beginClose(Menus.Key(lease: "L", item: "view"), now: clock))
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
    let first = table.beginClose(key, now: clock)
    XCTAssertNotNil(first)
    XCTAssertTrue(table.idle().isEmpty)
    table.dropIdle(key, pressedAt: clock)
    XCTAssertNotNil(table.record(key), "nothing is dropped under a close")
    XCTAssertNil(table.beginClose(key, now: clock), "and the close has one taker")
    first.map { table.endClose($0, seen: true, closed: false, now: clock) }
    XCTAssertEqual(table.idle().count, 1)
    // A cause is written on it: it is left for its close.
    XCTAssertEqual(table.note(.stopped, kind: nil, now: clock) { _ in true }, [key])
    XCTAssertTrue(table.idle().isEmpty)
    XCTAssertFalse(table.lookDue(now: clock))
    table.dropIdle(key, pressedAt: clock)
    XCTAssertNotNil(table.record(key), "whoever asks is still told what became of it")
    // It is closed. What is left is a note, and nothing closes a note.
    let second = table.beginClose(key, now: clock)
    XCTAssertNotNil(second)
    second.map { table.endClose($0, seen: true, closed: true, now: clock) }
    XCTAssertNil(table.beginClose(key, now: clock))
    XCTAssertTrue(table.note(.locked, kind: nil, now: clock) { _ in true }.isEmpty)
    XCTAssertTrue(table.idle().isEmpty)
  }

  func testTheTableEndsNoRecordUnderAPressOrAfterOneThatWentOutSinceTheCloseBegan() throws {
    let table = Menus()
    let key = Menus.Key(lease: "L", item: "route")
    // A press is going out while the close finds the menu closed: it can bring the menu up yet.
    XCTAssertTrue(table.pressing(key, depth: 0, statusItem: false, hold: nil, agent: "clara", now: clock))
    XCTAssertEqual(table.note(.stopped, kind: nil, now: clock) { _ in true }, [key])
    table.endClose(try XCTUnwrap(table.beginClose(key, now: clock)), seen: false, closed: true, now: clock)
    XCTAssertEqual(table.record(key)?.live, true)
    XCTAssertEqual(table.record(key)?.closing, false)
    XCTAssertNil(table.record(key)?.since, "the act that is pressing closes the menu as it ends, and its time starts with that close")
    table.pressed(key, fresh: true, sent: true)
    // The item is pressed again while a close of its menu is at the app, and that press is over before the close.
    let taken = try XCTUnwrap(table.beginClose(key, now: clock))
    XCTAssertFalse(table.pressing(key, depth: 0, statusItem: false, hold: nil, agent: "clara", now: clock.addingTimeInterval(1)),
                   "the record under a close is kept, cause and all")
    table.pressed(key, fresh: false, sent: true)
    table.endClose(taken, seen: true, closed: true, now: clock.addingTimeInterval(2))
    XCTAssertEqual(table.record(key)?.live, true, "the press since can have brought the menu up again")
    XCTAssertEqual(table.record(key)?.cause, .stopped)
    // The next close finds it closed with no press since: that is the end of it.
    table.endClose(try XCTUnwrap(table.beginClose(key, now: clock.addingTimeInterval(3))), seen: false, closed: true, now: clock.addingTimeInterval(3))
    XCTAssertEqual(table.record(key)?.live, false)
    XCTAssertEqual(table.record(key)?.seen, true, "what an earlier close saw is kept")
    // A press that set out before a close began, and was over while the close was still at the app.
    let view = Menus.Key(lease: "L", item: "view")
    func pressView() -> Bool { table.pressing(view, depth: 0, statusItem: false, hold: nil, agent: "clara", now: clock) }
    XCTAssertTrue(pressView())
    XCTAssertEqual(table.note(.stopped, kind: nil, now: clock) { $0.key == view }, [view])
    let begun = try XCTUnwrap(table.beginClose(view, now: clock))
    table.pressed(view, fresh: true, sent: true)
    table.endClose(begun, seen: false, closed: true, now: clock)
    XCTAssertEqual(table.record(view)?.live, true, "its press can have brought the menu up after the close's last look")
    // A record that was taken back and written anew while a close was at the app is not the one that close began with.
    let tools = Menus.Key(lease: "L", item: "tools")
    func pressTools() -> Bool { table.pressing(tools, depth: 0, statusItem: false, hold: nil, agent: "clara", now: clock) }
    XCTAssertTrue(pressTools())
    XCTAssertFalse(pressTools())
    table.pressed(tools, fresh: false, sent: false)
    XCTAssertEqual(table.note(.stopped, kind: nil, now: clock) { $0.key == tools }, [tools])
    let old = try XCTUnwrap(table.beginClose(tools, now: clock))
    table.pressed(tools, fresh: true, sent: false)
    XCTAssertNil(table.record(tools), "nothing of either press went out")
    XCTAssertTrue(pressTools())
    table.pressed(tools, fresh: true, sent: true)
    XCTAssertFalse(table.mayCancel(old, now: clock), "it sends no cancel to the menu that the new press brought up")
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
    XCTAssertEqual(table.note(.userInput, kind: "key", now: clock) { _ in true }, [key])
    XCTAssertFalse(press())
    XCTAssertEqual(table.record(key)?.cause, .userInput, "the close has not begun")
    // The close runs while that press is going out and finds the menu closed. The record stays for the act to close.
    table.endClose(try XCTUnwrap(table.beginClose(key, now: clock)), seen: true, closed: true, now: clock)
    XCTAssertEqual(table.record(key)?.live, true)
    // Another press of the item while the first is still going out: the cause stays for both.
    XCTAssertFalse(press())
    XCTAssertEqual(table.record(key)?.cause, .userInput, "an act is still to close the menu as it ends")
    table.pressed(key, fresh: false, sent: true)
    table.pressed(key, fresh: false, sent: true)
    // A close that ran and left the menu up. The cause is over, and the next press opens the menu anew.
    table.endClose(try XCTUnwrap(table.beginClose(key, now: clock)), seen: true, closed: false, now: clock)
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
    XCTAssertEqual(table.note(.locked, kind: nil, now: clock) { _ in true }, [key])
    table.endClose(try XCTUnwrap(table.beginClose(key, now: clock)), seen: false, closed: false, now: clock)
    XCTAssertEqual(table.note(nil, kind: nil, now: clock) { $0.cause == .locked }, [key])
    XCTAssertFalse(press())
    XCTAssertEqual(table.record(key)?.cause, .locked, "the close at the unlock has not begun")
    // A cause that comes while a close is under way is served by that close: nothing is owed after it.
    let view = Menus.Key(lease: "L", item: "view")
    XCTAssertTrue(table.pressing(view, depth: 0, statusItem: false, hold: nil, agent: "clara", now: clock))
    table.pressed(view, fresh: true, sent: true)
    XCTAssertEqual(table.note(.stopped, kind: nil, now: clock) { $0.key == view }, [view])
    let under = try XCTUnwrap(table.beginClose(view, now: clock))
    XCTAssertEqual(table.note(.leaseEnded, kind: nil, now: clock) { $0.key == view }, [view])
    XCTAssertNil(table.beginClose(view, now: clock), "one close at a time")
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

  func testTheTableGivesTheOutermostMenuFirst() {
    let table = Menus()
    let under = Menus.Key(lease: "L", item: "export"), top = Menus.Key(lease: "L", item: "route")
    XCTAssertTrue(table.pressing(under, depth: 1, statusItem: false, hold: nil, agent: "clara", now: clock))
    XCTAssertTrue(table.pressing(top, depth: 0, statusItem: false, hold: nil, agent: "clara", now: clock.addingTimeInterval(1)))
    XCTAssertEqual(table.live().map(\.key), [top, under], "though the menu under it was written down first")
    XCTAssertEqual(table.all(lease: "L").map(\.key), [top, under])
    XCTAssertEqual(table.note(.stopped, kind: nil, now: clock) { _ in true }, [top, under])
  }

  func testTheTableEndsARecordWhoseTimeIsOver() throws {
    let table = Menus()
    let key = Menus.Key(lease: "L", item: "route")
    func failedClose(_ at: Date) throws {
      table.endClose(try XCTUnwrap(table.beginClose(key, now: at)), seen: true, closed: false, now: at)
    }
    XCTAssertTrue(table.pressing(key, depth: 0, statusItem: false, hold: nil, agent: "clara", now: clock))
    table.pressed(key, fresh: true, sent: true)
    // A close that fails with no cause on the record starts no time. The menu is still looked at, and still
    // closed at the next cause: its lease lives.
    try failedClose(clock)
    XCTAssertNil(table.record(key)?.since)
    XCTAssertEqual(table.idle().map(\.key), [key])
    // With a cause on it, the time runs from the end of the first close that left it there.
    XCTAssertEqual(table.note(.leaseEnded, kind: nil, now: clock) { _ in true }, [key])
    try failedClose(clock.addingTimeInterval(1))
    try failedClose(clock.addingTimeInterval(3))
    XCTAssertEqual(table.record(key)?.since, clock.addingTimeInterval(1), "the first of them")
    // A moment before it is over a close may still begin, and may still send its cancel.
    let late = clock.addingTimeInterval(1 + MenuClosing.retryFor - 0.25)
    let taken = try XCTUnwrap(table.beginClose(key, now: late))
    XCTAssertTrue(table.mayCancel(taken, now: late))
    // Once it is over that close sends nothing more. It ends the record itself: no cause ends it under it.
    let over = clock.addingTimeInterval(1 + MenuClosing.retryFor)
    XCTAssertFalse(table.mayCancel(taken, now: over))
    XCTAssertTrue(table.note(.stopped, kind: nil, now: over) { _ in true }.isEmpty)
    table.prune(now: over)
    XCTAssertEqual(table.record(key)?.live, true)
    table.endClose(taken, seen: true, closed: false, now: over)
    let ended = try XCTUnwrap(table.record(key))
    XCTAssertFalse(ended.live)
    XCTAssertTrue(ended.unclosed)
    XCTAssertEqual(ended.endedAt, over)
    XCTAssertNil(table.beginClose(key, now: over))
    // Whoever asks is told once: not closed, and why the helper had set out to close it.
    let told = table.tell(lease: "L")
    XCTAssertFalse(told.closed)
    XCTAssertEqual(told.cause, .leaseEnded)
    XCTAssertNil(table.record(key))
    XCTAssertTrue(table.tell(lease: "L").closed, "nothing is left to tell")
    // A close that would begin once the time is over does not begin: the record ends there.
    XCTAssertTrue(table.pressing(key, depth: 0, statusItem: false, hold: nil, agent: "clara", now: clock))
    table.pressed(key, fresh: true, sent: true)
    XCTAssertEqual(table.note(.stopped, kind: nil, now: clock) { _ in true }, [key])
    try failedClose(clock)
    XCTAssertNil(table.beginClose(key, now: clock.addingTimeInterval(MenuClosing.retryFor)))
    XCTAssertEqual(table.record(key)?.unclosed, true)
    // A menu the lease pressed open after that does not make it old news: it may be up yet.
    let view = Menus.Key(lease: "L", item: "view")
    XCTAssertTrue(table.pressing(view, depth: 0, statusItem: false, hold: nil, agent: "clara", now: clock.addingTimeInterval(MenuClosing.retryFor + 1)))
    XCTAssertEqual(table.tell(lease: "L").cause, .stopped)
  }

  func testTheTableStartsNoTimeUnderALockAndEndsWhatIsFoundLateWhenItsTimeWasOver() throws {
    let table = Menus()
    let key = Menus.Key(lease: "L", item: "route")
    func failedClose(_ at: Date, locked: Bool) throws {
      table.endClose(try XCTUnwrap(table.beginClose(key, now: at)), seen: true, closed: false, now: at, locked: locked)
    }
    XCTAssertTrue(table.pressing(key, depth: 0, statusItem: false, hold: nil, agent: "clara", now: clock))
    table.pressed(key, fresh: true, sent: true)
    XCTAssertEqual(table.note(.locked, kind: nil, now: clock) { _ in true }, [key])
    // The close under the lock fails: no time runs. An hour on, a lease that ends there tries again and gives
    // nothing up.
    try failedClose(clock, locked: true)
    XCTAssertNil(table.record(key)?.since)
    let hour = clock.addingTimeInterval(3600)
    XCTAssertEqual(table.note(.leaseEnded, kind: nil, now: hour) { _ in true }, [key])
    try failedClose(hour, locked: true)
    XCTAssertEqual(table.record(key)?.live, true)
    // A close that fails once the screen is unlocked starts the time, and a lock stops it again.
    try failedClose(hour, locked: false)
    XCTAssertEqual(table.record(key)?.since, hour)
    try failedClose(hour.addingTimeInterval(1), locked: true)
    XCTAssertNil(table.record(key)?.since)
    // Found late, the record ended when its time was over, and what became of it is kept no longer for that.
    try failedClose(hour.addingTimeInterval(2), locked: false)
    let over = hour.addingTimeInterval(2 + MenuClosing.retryFor)
    table.prune(now: over.addingTimeInterval(MenuClosing.noteKept - 1))
    XCTAssertEqual(table.record(key)?.endedAt, over)
    XCTAssertEqual(table.record(key)?.unclosed, true)
    table.prune(now: over.addingTimeInterval(MenuClosing.noteKept))
    XCTAssertNil(table.record(key))
    // A clock that was set back ends a record as well: how long ago its close failed cannot be told.
    XCTAssertTrue(table.pressing(key, depth: 0, statusItem: false, hold: nil, agent: "clara", now: clock))
    table.pressed(key, fresh: true, sent: true)
    XCTAssertEqual(table.note(.stopped, kind: nil, now: clock) { _ in true }, [key])
    try failedClose(clock, locked: false)
    XCTAssertTrue(table.note(.userInput, kind: "key", now: clock.addingTimeInterval(-60)) { _ in true }.isEmpty)
    XCTAssertEqual(table.record(key)?.unclosed, true)
    XCTAssertEqual(table.record(key)?.endedAt, clock.addingTimeInterval(-60))
  }
}
