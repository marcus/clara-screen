// The Apple menu, for input that names no element.
//
// The Apple menu is the Mac's and not the app's: Restart, Shut Down, Sleep and Log Out are in it, none of them with a
// shortcut for the session shortcut check to catch. A press in it by ref is refused where the ref is looked up
// (Runner.checkMenuBarItem), and a menu path does not go into it. Input that names no element is held here: keys,
// which go wherever the keyboard is, and an act at a point, which goes to whatever is under the point.
//
// Both are told by the state of the menu bar as accessibility reports it, and not by the way there. The keyboard
// gets into the menu bar by a shortcut of the Mac's, which is refused where it is one (SystemShortcuts). But that
// shortcut can be set to other keys, the person can have pressed it, and a menu can be open for any reason.
import CoreGraphics
import Foundation

public enum AppleMenu {
  /// What one look at the first item of an app's menu bar found.
  public enum Look: Equatable {
    /// The item is not selected, no menu under it is open and the app's keyboard is not in it. Or the app names no
    /// menu bar, and so has no such item.
    case away
    /// The item is selected, a menu under it is open, or the app names an element in it as its keyboard focus.
    case there
    /// The look was not answered: the app did not say which item is first in its menu bar, or that item did not
    /// say how it stands. That is not an item that is not selected.
    case unread
  }

  static let menuRoles: Set<String> = ["AXMenuBarItem", "AXMenu", "AXMenuItem"]

  /// Whose the menu is, for every refusal about it. The bar's own window and a status item are no app's window.
  static func whose(_ w: WindowInfo) -> String {
    (w.systemChrome ? "It is the Mac's and no app's" : "It is the Mac's, not \(w.app)'s") + " (Restart, Shut Down, Log Out)"
  }

  /// How far the keys of an act got before a refusal in the middle of them, in words; nil when no input went.
  static func wentBefore(_ d: Delivery) -> String? {
    func counted(_ n: Int, _ what: String) -> String { "\(n) \(what)\(n == 1 ? "" : "s")" }
    if d.typed > 0 { return counted(d.typed, "character") }
    if d.combosSent > 0 { return counted(d.combosSent, "key combination") }
    return d.sent ? "input of this act" : nil
  }

  /// Keys that were not sent because the Apple menu is open or has the keyboard. The same call would be refused
  /// again while it is so, and the refusal names the one key that closes it.
  static func keysHeld(_ w: WindowInfo, foreground: Bool, _ d: Delivery) -> ScreenError {
    let state = foreground || w.systemChrome ? "the Apple menu is open, or the keyboard is in it" : "the Apple menu of \(w.app) is open, or the keyboard is in it"
    let rule = foreground ? "while it is so, no key is sent in front but Escape, which closes it"
                          : "while it is so, no key is sent \(w.systemChrome ? "here" : "to \(w.app)"), since the person may be in that menu. Escape with method foreground closes it"
    let before = wentBefore(d).map { "; \($0) went before, so read the window before sending the rest" } ?? ""
    return ScreenError(.badRequest, "\(state). \(whose(w)): \(rule)\(before)", retryable: false, extra: ["reason": "apple_menu"])
  }

  /// Keys that were not sent because the look was not answered. `app` is the app that did not answer, or nil when
  /// the app whose menu bar is on screen could not be read at all. Nothing of what was to go went, so the same call
  /// may be sent again where no input of the act went before.
  static func keysUnread(_ app: String?, _ d: Delivery) -> ScreenError {
    let who = app.map { "\($0) did not answer how the first item of its menu bar stands" } ?? "which app's menu bar is on screen could not be read"
    let again = app == nil ? "send the call again" : "the app may be busy, so send the call again"
    let next = wentBefore(d).map { "\($0) went before them, so read the window before sending the rest" } ?? again
    return ScreenError(.failed, "\(who), so whether the keyboard is in the Apple menu is not known and the keys were not sent; \(next)",
                       retryable: !d.sent, extra: ["reason": "menu_unknown"])
  }

  /// What became of the pointer when a look under a point refused, for the end of the refusal.
  enum PointerLeft {
    /// Nothing of the pointer went: the look came before its first event at that point.
    case nothing
    /// A step of a live pointer with a button held: the pointer and the button are where they were.
    case held
    /// A drag that had begun: it went back to where it began and was let go there.
    case dragBack
  }

  /// An act at a point that was not sent because the Apple menu is under the point.
  static func pointerHeld(_ w: WindowInfo, _ left: PointerLeft = .nothing) -> ScreenError {
    let rule: String
    switch left {
    case .nothing: rule = "and nothing in it is clicked. Where it is open, Escape closes it"
    case .held: rule = "and the pointer does not go there with a button held: it stayed where it was, and so did the button. Where the menu is open, Escape closes it"
    case .dragBack: rule = "and the pointer does not go there with a button held: the drag went back to where it began and was let go there. Where the menu is open, Escape closes it"
    }
    return ScreenError(.badRequest, "the Apple menu is under that point: its title, or something in it. \(whose(w)), \(rule)",
                       retryable: false, extra: ["reason": "apple_menu"])
  }

  /// The same for a look under the point that was not answered. `app` is the app that did not answer, or nil when
  /// the app whose menu bar is on screen could not be read at all. `sent` is whether input of the same act went out
  /// before: the same call may be sent again only where none did.
  static func pointerUnread(_ app: String?, _ left: PointerLeft = .nothing, sent: Bool) -> ScreenError {
    let who = app.map { "\($0) did not answer what is under that point" } ?? "which app's menu bar is on screen could not be read"
    let busy = app == nil ? "" : "the app may be busy, so "
    let then: String
    switch left {
    case .nothing:
      then = sent ? "nothing was pressed there; input of this act went before, so read the window before sending the rest"
                  : "nothing was pressed there; \(busy)send the call again"
    case .held:
      then = "the pointer did not go there: it stayed where it was, and so did the button; \(busy)send the step again"
    case .dragBack:
      then = "the pointer did not go there: the drag went back to where it began and was let go there, so read the window before trying again"
    }
    // Only a look that came before any input of the act leaves the same call to be sent again as it is.
    let again = left == .held || (left == .nothing && !sent)
    return ScreenError(.failed, "\(who), so whether the Apple menu is there is not known and \(then)", retryable: again, extra: ["reason": "menu_unknown"])
  }
}

extension Runner {
  /// One look at the first item of app `pid`'s menu bar, where macOS puts the Apple menu.
  ///
  /// Three signs say that the keyboard or an open menu is there, and any one of them is enough: the item reports
  /// itself selected, a menu under it has a size (an open menu has one and a closed one has none), or the app names
  /// as its keyboard focus the item or an element in a menu under it. What a bar item reports while it is only
  /// highlighted, with its menu closed, is not known from a run, which is why all three are asked.
  ///
  /// An app that names no menu bar has no Apple menu to be in. One that does not answer for its bar, or whose first
  /// item does not answer for itself, has not said that the item is not selected. The other two signs add to that
  /// answer where they are given: an app that has said how its first item stands and does not say where its
  /// keyboard is has still answered the look.
  func appleMenuLook(pid: Int32) -> AppleMenu.Look {
    let first = platform.firstMenuBarItem(pid: pid)
    guard first.answered else { return .unread }
    guard let item = first.item else { return .away }
    switch platform.liveInfo(item) {
    case .ok(let info): if info.selected == true { return .there }
    case .gone, .denied, .unresponsive: return .unread
    }
    for menu in platform.children(item) {
      if let box = platform.box(menu), box.role == "AXMenu", let frame = box.frame, !(frame.width == 0 && frame.height == 0) { return .there }
    }
    if case .named(let focus) = platform.focusReading(pid: pid), hangs(focus, under: item) { return .there }
    return .away
  }

  /// Whether `e` is `item`, or sits in a menu that hangs from it: its parents are followed while they are menus and
  /// items of menus.
  private func hangs(_ e: P.Element, under item: P.Element) -> Bool {
    var current = e
    for _ in 0..<16 {
      if current == item { return true }
      guard let box = platform.box(current), AppleMenu.menuRoles.contains(box.role), let parent = platform.parent(current) else { return false }
      current = parent
    }
    return false
  }

  /// Whether `e`, an element of app `pid`, is the Apple menu's item in the menu bar or lies in a menu under it; nil
  /// when that could not be told. Its parents are followed while they are menus and items of menus, up to the item
  /// of the menu bar they hang from. That item is the Apple menu when it is titled so, or when it is the first of
  /// the bar its app names as its menu bar. A menu that hangs from no bar (a context menu, a pop-up button's) is
  /// the window's own.
  private func inAppleMenu(_ e: P.Element, pid: Int32) -> Bool? {
    var current = e
    for _ in 0..<16 {
      guard let box = platform.box(current) else { return nil }
      if box.role == "AXMenuBarItem" {
        if platform.info(current).map(AXTree.isAppleMenu) == true { return true }
        let first = platform.firstMenuBarItem(pid: pid)
        if let item = first.item { return item == current }
        return first.answered ? false : nil
      }
      guard box.role == "AXMenu" || box.role == "AXMenuItem", let parent = platform.parent(current) else { return false }
      current = parent
    }
    return false
  }

  /// The apps whose Apple menu input for window `w` could reach, each of which is asked; nil when that could not be
  /// told.
  ///
  /// Behind, input is posted to the window's app and to no other, so that app answers for itself and the owner of
  /// the bar on screen is not asked for. In front it goes wherever the keyboard or the point is: the app of the
  /// window, which the act has brought forward (a step of the live pointer looks before it does, with no lock held
  /// that a stop takes), and the app whose menu bar is on screen where that is another one (an app with no menu
  /// bar of its own is in front, the bar has not changed hands yet, or the window is still to come forward). For
  /// system chrome no app is brought forward and the window's own process has no menu bar: the bar's own window
  /// and a status item lie in the bar on screen, so there it is that bar's owner alone, in front and behind.
  ///
  /// An owner that could not be read is nil wherever it is asked for. The bar on screen is not taken for the
  /// window's app's own on no answer.
  private func barApps(for w: WindowInfo, foreground: Bool) -> [Int32]? {
    if !foreground, !w.systemChrome { return [w.pid] }
    guard let owner = platform.menuBarOwner() else { return nil }
    if w.systemChrome { return [owner] }
    return owner == w.pid ? [w.pid] : [w.pid, owner]
  }

  /// The app `pid` for a refusal about a look it did not answer: the window's own app by its name. Another app,
  /// the one whose menu bar is on screen, is not named: the caller was let into the window's app and into no
  /// other, and that one may be hidden from agents.
  private func barAppName(_ pid: Int32, _ w: WindowInfo) -> String {
    pid == w.pid ? w.app : "the app whose menu bar is on screen"
  }

  /// Asked before a key goes out, in front or behind. `combo` is the combination that is to go, nil for text.
  ///
  /// In front the keys go wherever the keyboard is. While that is the Apple menu only Escape goes, which closes a
  /// menu and leaves the bar. So Escape goes without a look, and everything else is looked up first.
  ///
  /// Behind, the keys go to the window's app. While its Apple menu is open or has the keyboard, the person is in
  /// that menu, or the app is in a state an agent has no business in, and what an app that is following a menu does
  /// with a key posted to it is not known. No key at all goes to it then, Escape included.
  func holdKeysForAppleMenu(_ w: WindowInfo, foreground: Bool, combo: Keys.Combo?, _ d: Delivery) throws {
    if foreground, let combo, combo.keyCode == Keys.escape, combo.mods.isEmpty { return }
    guard let apps = barApps(for: w, foreground: foreground) else { throw AppleMenu.keysUnread(nil, d) }
    for pid in apps {
      switch appleMenuLook(pid: pid) {
      case .away: continue
      case .there: throw AppleMenu.keysHeld(w, foreground: foreground, d)
      case .unread: throw AppleMenu.keysUnread(barAppName(pid, w), d)
      }
    }
  }

  /// Asked before a pointer event presses, releases or scrolls at `p`, and before one moves there with a button
  /// held. In front the event goes to whatever is under the point on screen, whichever window the act named: the
  /// bar's own window is system chrome, and its frame is the bar, so a point on the Apple menu's title is inside the
  /// window an act may name, and an open Apple menu can lie over the window of the app in front. Behind, the event
  /// is posted to the window's app, and an app that is following an open menu of its own takes what comes by where
  /// it is on screen. And a button that went down on another item of the bar opens the Apple menu when it is
  /// dragged over its title, which is why a held button is looked at on its way and not only where it is let go.
  ///
  /// Each app that could have its Apple menu there (barApps) is asked for its element under the point, by one hit
  /// test. `left` is what became of the pointer when the look refuses, and `sent` whether input of the same act
  /// went out before.
  func holdPointerForAppleMenu(at p: CGPoint, _ w: WindowInfo, foreground: Bool, _ left: AppleMenu.PointerLeft = .nothing, sent: Bool) throws {
    guard let apps = barApps(for: w, foreground: foreground) else { throw AppleMenu.pointerUnread(nil, left, sent: sent) }
    for pid in apps {
      let hit = platform.element(at: p, pid: pid)
      guard hit.answered else { throw AppleMenu.pointerUnread(barAppName(pid, w), left, sent: sent) }
      guard let under = hit.element else { continue }
      guard let inMenu = inAppleMenu(under, pid: pid) else { throw AppleMenu.pointerUnread(barAppName(pid, w), left, sent: sent) }
      if inMenu { throw AppleMenu.pointerHeld(w, left) }
    }
  }
}
