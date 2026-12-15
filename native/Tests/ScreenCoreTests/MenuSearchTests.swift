import XCTest
@testable import ScreenCore

// The search of a menu bar for a key equivalent: level by level, within its time and its element limit, and with a
// bar that was not read to the end kept apart from one that lists no such command.

private func barItem(_ label: String, _ menu: String) -> (NodeInfo, [String]) { (NodeInfo(role: "AXMenuBarItem", label: label), [menu]) }
private func menuOf(_ items: String...) -> (NodeInfo, [String]) { (NodeInfo(role: "AXMenu"), items) }
private func command(_ label: String, _ keys: MenuShortcut? = nil, opens submenu: String? = nil) -> (NodeInfo, [String]) {
  (NodeInfo(role: "AXMenuItem", label: label, shortcut: keys), submenu.map { [$0] } ?? [])
}

/// The menu bar of a made-up app for ferry timetables. Every read is logged. A read the app answers costs `cost` on
/// the clock. One it does not answer costs the two seconds a read is given and counts as unanswered, as it does in
/// the helper's own sources. The bar starts with the Apple menu, as every app's does: a search passes it by, so its
/// three elements are in none of the counts below.
private final class TimetableMenus: AXSource {
  static let start = Date(timeIntervalSince1970: 3_000_000)
  var clock = TimetableMenus.start
  var cost: TimeInterval = 0
  /// Elements the app does not answer for: when asked for their items, and when asked for their own attributes.
  var silentItems: Set<String> = []
  var silentInfo: Set<String> = []
  var disabled: Set<String> = []
  /// Titles other than the ones below, by element: a Mac that titles its Apple menu otherwise, a menu named anew.
  var titles: [String: String] = [:]
  private(set) var asked: [String] = []
  private(set) var unanswered = 0
  /// The elements that were asked for their items, in the order they were asked.
  var itemsAsked: [String] { asked.filter { $0.hasPrefix("items ") }.map { String($0.dropFirst(6)) } }

  // As List is listed twice with one equivalent: in a submenu of File, and at the first level of View.
  // Duplicate and Car Deck share one at the first level of two menus.
  let nodes: [String: (NodeInfo, [String])] = [
    "bar": (NodeInfo(role: "AXMenuBar"), ["apple", "app", "file", "edit", "view"]),
    "apple": barItem("Apple", "appleMenu"),
    "appleMenu": menuOf("sleep"),
    "sleep": command("Sleep", MenuShortcut(char: "K", modifiers: 2)),
    "app": barItem("Timetable", "appMenu"),
    "appMenu": menuOf("about", "services", "quit"),
    "about": command("About Timetable"),
    "services": command("Services", opens: "servicesMenu"),
    "servicesMenu": menuOf("tides"),
    "tides": command("Look Up Tides", MenuShortcut(char: "L", modifiers: 1)),
    "quit": command("Quit Timetable", MenuShortcut(char: "Q")),
    "file": barItem("File", "fileMenu"),
    "fileMenu": menuOf("new", "export", "print"),
    "new": command("New Sailing", MenuShortcut(char: "N")),
    "export": command("Export", opens: "exportMenu"),
    "exportMenu": menuOf("asText", "asList"),
    "asText": command("As Text…", MenuShortcut(char: "E")),
    "asList": command("As List…", MenuShortcut(char: "E", modifiers: 1)),
    "print": command("Print…", MenuShortcut(char: "P")),
    "edit": barItem("Edit", "editMenu"),
    "editMenu": menuOf("all", "double", "find"),
    "all": command("Select All", MenuShortcut(char: "A")),
    "double": command("Duplicate", MenuShortcut(char: "D")),
    "find": command("Find", opens: "findMenu"),
    "findMenu": menuOf("findItem", "next"),
    "findItem": command("Find…", MenuShortcut(char: "F")),
    "next": command("Find Next", MenuShortcut(char: "G")),
    "view": barItem("View", "viewMenu"),
    "viewMenu": menuOf("list", "deck", "chart"),
    "list": command("As List", MenuShortcut(char: "E", modifiers: 1)),
    "deck": command("Car Deck", MenuShortcut(char: "D")),
    "chart": command("Tide Chart", MenuShortcut(char: "T")),
  ]

  func info(_ e: String) -> NodeInfo {
    asked.append("info \(e)")
    if silentInfo.contains(e) { clock += 2; unanswered += 1; return NodeInfo(role: "AXUnknown", enabled: false) }
    clock += cost
    var node = nodes[e]!.0
    if disabled.contains(e) { node.enabled = false }
    if let title = titles[e] { node.label = title }
    return node
  }
  func children(_ e: String) -> [String] {
    asked.append("items \(e)")
    if silentItems.contains(e) { clock += 2; unanswered += 1; return [] }
    clock += cost
    return nodes[e]!.1
  }
}

final class MenuSearchTests: XCTestCase {
  private func combo(_ s: String) -> Keys.Combo { try! Keys.parseCombo(s) }
  /// A search on the source's own clock, so that what its reads cost is the time the search sees pass.
  private func search(_ src: TimetableMenus, _ keys: String, maxNodes: Int = MenuShortcuts.maxNodes) -> MenuShortcuts.Search<String> {
    MenuShortcuts.search(root: "bar", source: src, combo: combo(keys), maxNodes: maxNodes, now: { src.clock })
  }

  /// A command of the first level is found before any submenu is asked for its items: not Services in the app's
  /// own menu, and not File > Export, both of which a walk that goes down first passes through on its way to Edit.
  /// It takes 23 reads here, where going down first takes 36.
  func testACommandOfTheFirstLevelIsFoundBeforeAnySubmenuIsAsked() {
    let src = TimetableMenus()
    XCTAssertEqual(search(src, "cmd+a"), .found(element: "all", path: "Edit > Select All"))
    XCTAssertEqual(src.itemsAsked, ["bar", "app", "file", "edit", "view", "appMenu", "fileMenu", "editMenu"])
    XCTAssertEqual(src.asked.count, 23)
    // New Sailing is in the second menu, and the menus after it are not asked for their items either.
    let second = TimetableMenus()
    XCTAssertEqual(search(second, "cmd+n"), .found(element: "new", path: "File > New Sailing"))
    XCTAssertEqual(second.itemsAsked, ["bar", "app", "file", "edit", "view", "appMenu", "fileMenu"])
  }

  /// Of two items with the same keys the one nearer the bar is found, where a walk that goes down first finds the
  /// one in the earlier menu. Of two at one level it is the first in menu order. A command in a submenu is found
  /// once the first level of every menu has been read, which is more reads than going down first takes: 52 for 46
  /// here, and 46 for 12 for the one in a submenu of the first menu.
  func testOfTwoItemsWithTheSameKeysTheOneNearerTheBarIsFound() {
    XCTAssertEqual(search(TimetableMenus(), "cmd+shift+e"), .found(element: "list", path: "View > As List"))
    XCTAssertEqual(search(TimetableMenus(), "cmd+d"), .found(element: "double", path: "Edit > Duplicate"))
    let deeper = TimetableMenus()
    XCTAssertEqual(search(deeper, "cmd+g"), .found(element: "next", path: "Edit > Find > Find Next"))
    XCTAssertEqual(Array(deeper.itemsAsked.prefix(9)), ["bar", "app", "file", "edit", "view", "appMenu", "fileMenu", "editMenu", "viewMenu"])
    XCTAssertEqual(Array(deeper.itemsAsked.suffix(3)), ["servicesMenu", "exportMenu", "findMenu"], "submenus in menu order, up to the one that has it")
    XCTAssertEqual(deeper.asked.count, 52)
    let early = TimetableMenus()
    XCTAssertEqual(search(early, "cmd+shift+l"), .found(element: "tides", path: "Timetable > Services > Look Up Tides"))
    XCTAssertEqual(early.asked.count, 46)
    XCTAssertEqual(search(TimetableMenus(), "cmd+t"), .found(element: "chart", path: "View > Tide Chart"))
    // The form for a caller that presses the item gives the same one.
    XCTAssertEqual(MenuShortcuts.find(root: "bar", source: TimetableMenus(), combo: combo("cmd+shift+e"))?.element, "list")
    XCTAssertEqual(MenuShortcuts.find(root: "bar", source: TimetableMenus(), combo: combo("cmd+g"))?.path, "Edit > Find > Find Next")
  }

  /// One search takes six seconds at most. Each read costs a quarter of a second here, so 24 reads use the time
  /// up: a command they reach is found, and a search they do not finish says that it was not finished.
  func testASearchThatRunsOutOfTimeSaysSoAndReadsNoMore() {
    XCTAssertEqual(MenuShortcuts.budget, 6)
    let reached = TimetableMenus(); reached.cost = 0.25
    XCTAssertEqual(search(reached, "cmd+a"), .found(element: "all", path: "Edit > Select All"))
    let miss = TimetableMenus(); miss.cost = 0.25
    XCTAssertEqual(search(miss, "cmd+j"), .unread(.slow))
    XCTAssertEqual(miss.asked.count, 24, "no read once the time is up")
    XCTAssertEqual(miss.clock.timeIntervalSince(TimetableMenus.start), 6)
    // A command in a submenu the time does not reach is not said to be in no menu.
    let deep = TimetableMenus(); deep.cost = 0.25
    XCTAssertEqual(search(deep, "cmd+g"), .unread(.slow))
    // An app that stops answering after its menu bar costs two seconds a read: three of them use the time up,
    // and the cause that is named is the app's silence.
    let hung = TimetableMenus()
    hung.silentInfo = Set(hung.nodes.keys).subtracting(["bar"])
    hung.silentItems = hung.silentInfo
    XCTAssertEqual(search(hung, "cmd+a"), .unread(.silent))
    XCTAssertEqual(hung.asked, ["items bar", "info app", "info file", "info edit"])
    XCTAssertEqual(hung.clock.timeIntervalSince(TimetableMenus.start), 6)
  }

  /// The same bar, read at no cost, is read to the end: 28 elements past the Apple menu, each asked for its
  /// attributes and for its items, and the bar for its items. Only then does a search say that no menu lists the keys.
  func testABarThatIsReadToTheEndListsNoSuchCommand() {
    let whole = TimetableMenus()
    XCTAssertEqual(search(whole, "cmd+j"), .unlisted)
    XCTAssertEqual(whole.asked.count, 57)
    XCTAssertEqual(whole.unanswered, 0)
    XCTAssertNil(MenuShortcuts.find(root: "bar", source: TimetableMenus(), combo: combo("cmd+j")))
    // A disabled menu is skipped with its items, as before.
    let off = TimetableMenus(); off.disabled = ["find"]
    XCTAssertEqual(search(off, "cmd+g"), .unlisted)
    XCTAssertFalse(off.itemsAsked.contains("find"))
  }

  /// A menu whose app did not answer for its items is not a menu with no items. With nothing found elsewhere the
  /// search says that the bar was not read, and what the rest of the bar lists is still found.
  func testAMenuThatDidNotAnswerIsNotTakenForOneThatListsNothing() {
    let src = TimetableMenus(); src.silentItems = ["viewMenu"]
    XCTAssertEqual(search(src, "cmd+j"), .unread(.silent))
    XCTAssertEqual(src.unanswered, 1)
    XCTAssertEqual(src.asked.count, 51, "the rest of the bar is read all the same")
    XCTAssertLessThan(src.clock.timeIntervalSince(TimetableMenus.start), MenuShortcuts.budget, "the time was not up")
    // Tide Chart is in the menu that did not answer.
    let hidden = TimetableMenus(); hidden.silentItems = ["viewMenu"]
    XCTAssertEqual(search(hidden, "cmd+t"), .unread(.silent))
    // An item that did not answer for its own attributes may be the one.
    let mute = TimetableMenus(); mute.silentInfo = ["print"]
    XCTAssertEqual(search(mute, "cmd+p"), .unread(.silent))
    XCTAssertEqual(search(mute, "cmd+j"), .unread(.silent), "a second search of the same source counts from where it starts")
    // What another menu lists is found, whether the silent menu was asked before it or never.
    let first = TimetableMenus(); first.silentItems = ["appMenu"]
    XCTAssertEqual(search(first, "cmd+g"), .found(element: "next", path: "Edit > Find > Find Next"))
    XCTAssertEqual(first.unanswered, 1)
    let never = TimetableMenus(); never.silentItems = ["viewMenu"]
    XCTAssertEqual(search(never, "cmd+a"), .found(element: "all", path: "Edit > Select All"))
    XCTAssertEqual(never.unanswered, 0)
  }

  /// A bar with more elements than one search reads is not one that lists nothing, and what is within the limit
  /// is found.
  func testABarWithMoreElementsThanASearchReadsIsNotTakenForOneThatListsNothing() {
    XCTAssertEqual(MenuShortcuts.maxNodes, 6000)
    let src = TimetableMenus()
    XCTAssertEqual(search(src, "cmd+j", maxNodes: 16), .unread(.large))
    XCTAssertEqual(src.asked.count, 24, "the element past the limit is not asked")
    XCTAssertEqual(search(TimetableMenus(), "cmd+g", maxNodes: 16), .unread(.large))
    XCTAssertNil(MenuShortcuts.find(root: "bar", source: TimetableMenus(), combo: combo("cmd+g"), maxNodes: 16))
    XCTAssertEqual(search(TimetableMenus(), "cmd+a", maxNodes: 16), .found(element: "all", path: "Edit > Select All"))
    // 28 elements are under the bar past the Apple menu: a limit of 28 reads it to the end.
    XCTAssertEqual(search(TimetableMenus(), "cmd+j", maxNodes: 28), .unlisted)
    XCTAssertEqual(search(TimetableMenus(), "cmd+g", maxNodes: 28), .found(element: "next", path: "Edit > Find > Find Next"))
  }

  /// The first item of a menu bar is the Apple menu, whatever it is titled: a search passes it by before anything
  /// is asked of it. Sleep's keys stand only there, so they are in no menu for a search, and the rest of the bar is
  /// read to the end as it is without them.
  func testTheFirstItemOfTheBarIsPassedByUnreadWhateverItsTitle() {
    let inFirst = ["apple", "appleMenu", "sleep"]
    for title in ["Apple", "Orchard", ""] {
      let src = TimetableMenus(); src.titles["apple"] = title
      XCTAssertEqual(search(src, "cmd+opt+k"), .unlisted, title)
      XCTAssertEqual(src.asked.filter { read in inFirst.contains { read.hasSuffix(" " + $0) } }, [], "\(title): nothing was asked of the first item or of what is under it")
      XCTAssertEqual(src.asked.count, 57, title)
      // The lookup that takes disabled commands in is the same search.
      let lookup = TimetableMenus(); lookup.titles["apple"] = title
      XCTAssertEqual(ShortcutInventory(lookup).match(root: "bar", combo: combo("cmd+opt+k")), .unlisted, title)
      XCTAssertNil(MenuShortcuts.find(root: "bar", source: lookup, combo: combo("cmd+opt+k")), title)
    }
    // The same keys on a command of another menu are found there.
    let elsewhere = TimetableMenus(); elsewhere.titles["apple"] = "Orchard"
    XCTAssertEqual(search(elsewhere, "cmd+t"), .found(element: "chart", path: "View > Tide Chart"))
    // The second item is the app's own menu, whatever it is titled, and is searched like every other.
    for title in ["Timetable", "Orchard", ""] {
      let src = TimetableMenus(); src.titles["apple"] = "Orchard"; src.titles["app"] = title
      XCTAssertEqual(search(src, "cmd+q"), .found(element: "quit", path: title.isEmpty ? "Quit Timetable" : "\(title) > Quit Timetable"), title)
    }
    // A menu titled "Apple" that does not stand first is passed by as it was: the title is read, its items are not.
    let named = TimetableMenus(); named.titles["apple"] = "Orchard"; named.titles["view"] = "Apple"
    XCTAssertEqual(search(named, "cmd+t"), .unlisted)
    XCTAssertTrue(named.asked.contains("info view"))
    XCTAssertFalse(named.itemsAsked.contains("view"))
  }

  /// The lookup that takes disabled commands in hands on what its source's app left unanswered, so that its
  /// search knows of it, and says of a bar what the search says.
  func testTheLookupHandsOnWhatItsSourceLeftUnanswered() {
    let src = TimetableMenus(); src.silentItems = ["viewMenu"]
    let lookup = ShortcutInventory(src)
    XCTAssertEqual(lookup.unanswered, 0)
    _ = lookup.children("viewMenu")
    XCTAssertEqual(lookup.unanswered, 1)
  }

  func testTheLookupSaysOfABarWhatItsSearchSays() {
    let silent = TimetableMenus(); silent.silentItems = ["viewMenu"]
    XCTAssertEqual(ShortcutInventory(silent).match(root: "bar", combo: combo("cmd+j"), now: { silent.clock }), .unread(.silent))
    let slow = TimetableMenus(); slow.cost = 0.25
    XCTAssertEqual(ShortcutInventory(slow).match(root: "bar", combo: combo("cmd+j"), now: { slow.clock }), .unread(.slow))
    XCTAssertEqual(ShortcutInventory(TimetableMenus()).match(root: "bar", combo: combo("cmd+j")), .unlisted)
    XCTAssertEqual(ShortcutInventory(TimetableMenus()).match(root: "bar", combo: combo("cmd+g")), .item(path: "Edit > Find > Find Next", disabled: false))
    // A command under a disabled menu is found and said to be disabled, level by level as it was going down first.
    let off = TimetableMenus(); off.disabled = ["find"]
    XCTAssertEqual(ShortcutInventory(off).match(root: "bar", combo: combo("cmd+g")), .item(path: "Edit > Find > Find Next", disabled: true))
    XCTAssertEqual(MenuEquivalent.item(path: "Edit > Find > Find Next", disabled: true).item?.path, "Edit > Find > Find Next")
    XCTAssertNil(MenuEquivalent.unlisted.item)
    XCTAssertNil(MenuEquivalent.unread(.slow).item)
  }
}

extension MenuRoutingTests {
  /// A Cmd combination whose menu bar was not read to the end is not sent as key events: a menu may list it, and
  /// its command does not hear key events while the app is not in front. Nothing is sent, and the refusal says so.
  func testACombinationWhoseMenuBarWasNotReadIsNotSentAsKeyEvents() throws {
    let src = TimetableMenus(); src.silentItems = ["viewMenu"]
    mac.searchedMenu = { ShortcutInventory(src).match(root: "bar", combo: $0, now: { src.clock }) }
    XCTAssertThrowsError(try keys("cmd+j")) { error in
      let e = error as? ScreenError
      XCTAssertEqual(e?.code, .failed)
      XCTAssertEqual(e?.extra["reason"] as? String, "menu_unknown")
      XCTAssertEqual(e?.retryable, true, "nothing went out")
      XCTAssertEqual(e?.extra["input_sent"] as? Bool, false)
      XCTAssertNil(e?.extra["combos_sent"])
      let said = e?.detail ?? ""
      XCTAssertTrue(said.hasPrefix("Target did not answer when its menu bar was read, so whether a menu command has cmd+j is not known and the keys were not sent; the app may be busy, so send the call again."), said)
      XCTAssertTrue(said.contains("method foreground") && said.contains("method event"), said)
    }
    XCTAssertTrue(mac.posted.isEmpty, "no key went out as an event")
    XCTAssertEqual(mac.menuPresses, 0)
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("menu") })

    // After a combination that went, the rest is not sent, and the same call is not safe to send again.
    XCTAssertThrowsError(try keys("cmd+a cmd+j")) { error in
      let e = error as? ScreenError
      XCTAssertEqual(e?.code, .failed)
      XCTAssertEqual(e?.extra["reason"] as? String, "menu_unknown")
      XCTAssertEqual(e?.retryable, false)
      XCTAssertEqual(e?.extra["input_sent"] as? Bool, true)
      XCTAssertEqual(e?.extra["combos_sent"] as? Int, 1)
      XCTAssertTrue(e?.detail.hasSuffix("the keys were not sent; 1 key combination went before them, so read the window before sending the rest") == true, e?.detail ?? "")
    }
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertEqual(mac.log.filter { $0 == "menu Edit > Select All" }.count, 1)

    // A caller that says how the keys go is not asked about the menu bar.
    let reads = mac.menuReads
    XCTAssertEqual(try keys("cmd+j") { $0.method = .event }["method_used"] as? String, "event")
    XCTAssertEqual(mac.posted.count, 4)
    XCTAssertEqual(mac.menuReads, reads)

    // The same bar read to the end lists no such command, and the keys go as events as they did.
    let whole = TimetableMenus()
    mac.searchedMenu = { ShortcutInventory(whole).match(root: "bar", combo: $0, now: { whole.clock }) }
    XCTAssertEqual(try keys("cmd+j")["method_used"] as? String, "event")
    XCTAssertEqual(mac.posted.count, 8)
  }

  /// The refusal says why the bar was not read to the end. Only where the app may have been busy does it say to
  /// send the call again: a bar with more elements than are read has as many the next time.
  func testTheRefusalSaysWhyTheMenuBarWasNotReadToTheEnd() throws {
    let w = mac.windows[7]!, j = try Keys.parseCombo("cmd+j")
    let ways = "method foreground sends them to the app in front, and method event posts them to the window without the menu bar, for keys that no menu has"
    let rest = ", so whether a menu command has cmd+j is not known and the keys were not sent; "
    let slow = Runner<FakeMac>.menuUnread(w, j, .slow, sent: 0)
    XCTAssertEqual(slow.detail, "Target's menu bar was not read to the end in 6 s" + rest + "the app may be busy, so send the call again. Otherwise " + ways)
    let silent = Runner<FakeMac>.menuUnread(w, j, .silent, sent: 0)
    XCTAssertEqual(silent.detail, "Target did not answer when its menu bar was read" + rest + "the app may be busy, so send the call again. Otherwise " + ways)
    let large = Runner<FakeMac>.menuUnread(w, j, .large, sent: 0)
    XCTAssertEqual(large.detail, "Target's menu bar has more than 6000 elements, which is as many as are read" + rest + ways)
    for e in [slow, silent, large] {
      XCTAssertEqual(e.code, .failed)
      XCTAssertEqual(e.extra["reason"] as? String, "menu_unknown")
      XCTAssertNil(e.retryable, "the act says it from what was delivered")
    }
    let later = Runner<FakeMac>.menuUnread(w, j, .large, sent: 2)
    XCTAssertEqual(later.detail, "Target's menu bar has more than 6000 elements, which is as many as are read" + rest + "2 key combinations went before them, so read the window before sending the rest")
  }
}

extension RunnerTests {
  /// What a shortcut would press is part of what is approved. A menu bar that was not read to the end leaves that
  /// unknown, so the keys are not described as keys with no command.
  func testAShortcutWhoseMenuBarWasNotReadIsNotDescribedAsOneWithNoCommand() throws {
    var request = ActRequest(op: .keys, window: 7)
    request.keys = [try Keys.parseCombo("cmd+j")]
    mac.searchedMenu = { _ in .unread(.silent) }
    XCTAssertThrowsError(try runner.describe(request)) { error in
      XCTAssertEqual((error as? ScreenError)?.code, .timeout)
      XCTAssertEqual((error as? ScreenError)?.detail, "the menu bar was not read to the end, so what the shortcut presses is not known")
    }
    mac.searchedMenu = { _ in .unlisted }
    let facts = try runner.describe(request)
    XCTAssertEqual(facts["keys"] as? [String], ["cmd+j"])
    XCTAssertNil(facts["menuPath"])
    mac.searchedMenu = { _ in .item(path: "Sailings > Join Route", disabled: true) }
    XCTAssertEqual(try runner.describe(request)["menuPath"] as? [String], ["Sailings", "Join Route"])
    XCTAssertEqual(mac.menuPresses, 0)
    XCTAssertTrue(mac.posted.isEmpty)
  }
}
