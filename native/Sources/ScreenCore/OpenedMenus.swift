// The menus of the menu bar that acts opened, and the helper closing them itself.
//
// A press on an item of the menu bar, or on an item of an open menu that has a menu under it, leaves a menu on
// screen. While it is up, a key the person types can go to the menu and not to what they were working in. The act
// that opened it has answered by then, and whoever sent it closes the menu with another act. An act is input, and
// input is refused after a stop, for a while after the person's own input, once the lease has ended and under a
// lock. At each of those the menu stayed where it was.
//
// So each such menu is written down here before its press goes out, with the lease the press was sent under, and
// the helper closes it without being asked when
//  - screen control is stopped, or the agent that opened it is,
//  - the person's own input is seen while it is on the record,
//  - the lease ends that it was opened under, or the foreground lease its agent held then: given back, run out,
//    or gone with a client that cancelled its call or died,
//  - the screen locks, and again when it unlocks where the app did not answer under the lock.
// A client that is done with a menu asks for the same close (`menu_release`). That is asked of no lease, no stop
// and no pause after the person's input: it only lets go.
//
// Closing is the menu's own cancel action and nothing else, never a key and never an event. It goes only to an
// element that reads as a menu under the item that was pressed, and only while that menu reads open or does not
// say. So it cannot press a button of a sheet or a dialog, and a menu that is not on this record is left alone:
// a context menu, the menu of a pop-up button and whatever a click at a point opened are not written down.
//
// A menu can close with nobody telling the helper: its app closes it, or a pointer that an agent drives clicks
// somewhere else. A record of such a menu would take the menu the person opens there next for the one the act
// opened. So the record is looked at again after each act of the agent that opened it, and when the person moves
// the pointer, which is what comes before a click on the menu bar. A menu that reads closed by then is off the
// record. A move closes nothing.
//
// Nothing here waits for an app where a stop or the input tap runs. Those write the cause down and hand the close
// or the look to a worker (`Runner.spawn`). The table's lock is held for the table and for nothing else: never
// across a call to an app, a pause or a wait for the main thread.
//
// What cannot be had here:
//  - The first key. The tap that sees the person's input listens and holds nothing back, so the key that makes the
//    helper close the menu has gone to the menu already.
//  - A locked screen for certain. The cancel is sent when the screen locks, and an app that does not answer then
//    is asked again at the unlock.
//  - A helper that has died. Its record went with it.
import CoreGraphics
import Foundation

/// Why the helper closed a menu it had opened, as the reply to `menu_release` names it (`cause`).
public enum MenuCloseCause: String {
  /// Screen control was stopped, or the agent that opened the menu was.
  case stopped
  /// The person's own input was seen while the menu was on the record.
  case userInput = "user_input"
  /// The lease the menu was opened under ended, or the foreground lease its agent held when it opened.
  case leaseEnded = "lease_ended"
  /// The screen locked or went to sleep.
  case locked
}

public enum MenuClosing {
  /// How long a menu is given to come up after the press that opens it. A menu that never read open and reads
  /// closed after that is taken for a press that opened nothing.
  public static let settle: TimeInterval = 2
  /// How many looks that time is spread over, for a close that finds the menu not up yet.
  static let settleLooks = 20
  /// How long the menu's cancel action may take. It runs on a worker, so a stop does not wait for it.
  public static let cancelLimit: TimeInterval = 1
  /// How long the helper keeps what became of a menu that it closed for a cause of its own, for the client to ask.
  public static let noteKept: TimeInterval = 10
  /// How often at most the record is looked at again while the person moves the pointer.
  public static let lookEvery: TimeInterval = 0.25
}

/// The record itself: each menu by the lease its press was sent under and the item that was pressed.
final class OpenedMenus<Element: Hashable> {
  struct Key: Hashable {
    let lease: String
    /// The item that was pressed: an item of the menu bar, or an item of an open menu with a menu under it.
    let item: Element
  }

  struct Record {
    let key: Key
    /// Which record this is. One that was taken back and written again for the same item is another.
    let serial: Int
    /// How many menus are open above the one this press opens: none for an item of the menu bar.
    let depth: Int
    /// The item stands among the status items, where a menu is under it only while that menu is up.
    let statusItem: Bool
    /// The foreground lease the agent held when a press of the item last went out under one.
    var hold: String?
    let agent: String
    /// When a press on the item was last about to go out.
    var at: Date
    /// The acts that are pressing it now.
    var pressing = 1
    /// How many presses of the item are over. A close that began at one count and ends at another knows that a
    /// press came to its end in between.
    var pressEnded = 0
    /// A press of the item went out.
    var sent = false
    /// The menu read open at a look after the press.
    var seen = false
    /// Why the helper set out to close it. The first cause stays.
    var cause: MenuCloseCause?
    /// The kind of input, for a close at the person's input.
    var kind: String?
    /// A close is owed: a cause was written down, or is to be tried again, and no close has begun since.
    var owed = false
    /// A close is under way: one at a time.
    var closing = false
    /// Set once the menu reads closed. From then the record is a note for the client that asks.
    var endedAt: Date?
    var live: Bool { endedAt == nil }
  }

  /// What a client is told of the menus a lease opened.
  struct Told {
    var seen = false
    var closed = true
    var cause: MenuCloseCause?
    var kind: String?
  }

  private let lock = NSLock()
  private var records: [Key: Record] = [:]
  /// How many records were written.
  private var written = 0
  /// When the record was last looked at again for a move of the person's pointer.
  private var looked: Date?
  /// Such a look is still at an app. One at a time: an app that does not answer keeps one worker waiting, not many.
  private var looking = false

  /// Whether the table's lock is free at this moment. A test asks from inside a call to the app.
  var lockIsFree: Bool {
    guard lock.try() else { return false }
    lock.unlock()
    return true
  }

  /// A press on `key.item` is about to go out. True when this wrote a record, false when the menu was on it.
  ///
  /// A menu that is on the record stays on it, with what is written on it: a cause whose close is owed or under
  /// way is not lost to a press of the same item, and neither is one that another act is waiting to close as it
  /// ends. The act that sends this press then closes the menu as it ends. Only a cause whose close has run, with
  /// the menu still up after it and no press going out, is over: the press opens the menu anew, and the cause goes.
  func pressing(_ key: Key, depth: Int, statusItem: Bool, hold: String?, agent: String, now: Date) -> Bool {
    lock.withLock {
      if var r = records[key], r.live {
        if r.cause != nil, !r.owed, !r.closing, r.pressing == 0 { r.cause = nil; r.seen = false }
        r.pressing += 1; r.at = now; r.hold = hold ?? r.hold
        records[key] = r
        return false
      }
      written += 1
      records[key] = Record(key: key, serial: written, depth: depth, statusItem: statusItem, hold: hold, agent: agent, at: now)
      return true
    }
  }

  /// The act that pressed is over. A record written for a press of which nothing went out is taken back, unless
  /// another act is pressing the item now or a press of another act went out since.
  func pressed(_ key: Key, fresh: Bool, sent: Bool) {
    lock.withLock {
      guard var r = records[key], r.live else { return }
      r.pressing = max(0, r.pressing - 1)
      r.pressEnded += 1
      if sent { r.sent = true }
      records[key] = fresh && !r.sent && r.pressing == 0 ? nil : r
    }
  }

  func record(_ key: Key) -> Record? { lock.withLock { records[key] } }

  /// A lease's menus, the outermost first: closing that one takes the menus under it along.
  func all(lease: String) -> [Record] { lock.withLock { Self.ordered(records.values.filter { $0.key.lease == lease }) } }
  /// The menus still on the record, of one agent or of all.
  func live(agent: String? = nil) -> [Record] {
    lock.withLock { Self.ordered(records.values.filter { $0.live && (agent == nil || $0.agent == agent) }) }
  }
  /// Whether nothing is being done with a menu: no press of it is going out, no close is under way and no cause is
  /// written on it. Only such a menu is looked at again, and only such a menu is taken off the record by a look.
  /// One with a cause on it is left for its close, so that whoever asks is still told what became of it, and an
  /// app that did not answer for it is not asked again at every act.
  static func idle(_ r: Record) -> Bool { r.live && r.pressing == 0 && !r.closing && r.cause == nil }
  /// The menus that nothing is being done with, of one agent or of all.
  func idle(agent: String? = nil) -> [Record] { live(agent: agent).filter { Self.idle($0) } }

  /// Whether a look at the record is due for a move of the person's pointer: there is a menu on it that nothing is
  /// being done with, the last such look is over, and it began a while ago. Answering yes takes the look, and
  /// whoever took it says when it is over (`lookOver`).
  func lookDue(now: Date) -> Bool {
    lock.withLock {
      guard !looking, records.values.contains(where: { Self.idle($0) }) else { return false }
      if let looked, now.timeIntervalSince(looked) < MenuClosing.lookEvery, now >= looked { return false }
      looked = now; looking = true
      return true
    }
  }
  func lookOver() { lock.withLock { looking = false } }

  private static func ordered(_ found: [Record]) -> [Record] { found.sorted { ($0.depth, $0.at) < ($1.depth, $1.at) } }

  func sawOpen(_ key: Key) {
    lock.withLock { if var r = records[key], r.live { r.seen = true; records[key] = r } }
  }

  /// Takes out a record whose menu read closed, unless something is being done with it or it was pressed again
  /// since the look (`pressedAt` is when it was last pressed as the look knew it).
  func dropIdle(_ key: Key, pressedAt: Date) {
    lock.withLock { if let r = records[key], Self.idle(r), r.at == pressedAt { records[key] = nil } }
  }

  /// Writes `cause` on every menu still on the record that `matches` and has none, and answers with all that
  /// match, the outermost first. With no cause it only finds them. Each of them is owed a close from then on,
  /// until one begins (`beginClose`): whoever asks hands the close to a worker, which starts a moment later.
  func note(_ cause: MenuCloseCause?, kind: String?, where matches: (Record) -> Bool) -> [Key] {
    lock.withLock {
      var hit: [Record] = []
      for (key, var r) in records where r.live && matches(r) {
        if r.cause == nil, let cause { r.cause = cause; r.kind = kind }
        r.owed = true
        records[key] = r
        hit.append(r)
      }
      return Self.ordered(hit).map(\.key)
    }
  }

  /// Takes the close of a menu, unless one is under way or the menu is off the record. A close that was owed is
  /// owed no longer: it begins here, or the one under way stands for it.
  func beginClose(_ key: Key) -> Record? {
    lock.withLock {
      guard var r = records[key], r.live else { return nil }
      r.owed = false
      let taken = !r.closing
      r.closing = true
      records[key] = r
      return taken ? r : nil
    }
  }

  /// The close that `taken` stands for is over (`taken` is what `beginClose` gave). The record ends when the menu
  /// reads closed, unless a press of the item is going out, or one came to its end since this close began. Such
  /// a press can bring the menu up after the close's last look, so the record stays as it is, with its cause, and
  /// the act that sends the press closes the menu as it ends. A record that was written since for the same item
  /// is not the one this close began with, and is left as it is.
  func endClose(_ taken: Record, seen: Bool, closed: Bool, now: Date) {
    lock.withLock {
      guard var r = records[taken.key], r.serial == taken.serial else { return }
      r.closing = false
      r.seen = r.seen || seen
      if closed, r.pressing == 0, r.pressEnded == taken.pressEnded { r.endedAt = now }
      records[taken.key] = r
    }
  }

  /// What a client is told of a lease's menus, once: what is told of a menu that is closed is forgotten with it.
  /// A cause that closed a menu before the lease last pressed one open is no news of the menus it has now.
  func tell(lease: String) -> Told {
    lock.withLock {
      let mine = Self.ordered(records.values.filter { $0.key.lease == lease })
      var told = Told()
      guard let latest = mine.map(\.at).max() else { return told }
      for r in mine {
        if let ended = r.endedAt, r.cause != nil, ended < latest { continue }
        if r.seen { told.seen = true }
        if r.live { told.closed = false }
        if told.cause == nil, let cause = r.cause { told.cause = cause; told.kind = r.kind }
      }
      for r in mine where !r.live { records[r.key] = nil }
      return told
    }
  }

  /// Forgets what became of the menus nobody asked after.
  func prune(now: Date) {
    lock.withLock {
      for (key, r) in records {
        if let ended = r.endedAt, now.timeIntervalSince(ended) >= MenuClosing.noteKept { records[key] = nil }
      }
    }
  }
}

extension Runner {
  /// The record of a press that is going out, and whether this act wrote it.
  struct MenuOpening {
    let key: OpenedMenus<P.Element>.Key
    let fresh: Bool
  }

  /// What one look at a menu on the record found.
  enum MenuLook {
    /// The menu under the item has a size: it is on screen.
    case open
    /// It has none, or there is no menu under the item where one need not be.
    case closed
    /// The app did not answer, or the menu does not say where it is.
    case unknown
    /// The item is gone, is no item of a menu any more, or stands in a menu that reads closed: nothing is up
    /// under it, and nothing can come up.
    case gone
  }

  /// Writes down the menu an act is about to open, and answers with its record. Only a press, a click or an action
  /// on a ref counts, on an item of the menu bar or on an item of a menu that has a menu under it and hangs from
  /// the menu bar. A cancel opens nothing. A context menu and the menu of a pop-up button hang from no item of the
  /// menu bar, and a click at a point names no element: none of those is written down.
  func menuOpening(_ element: P.Element?, _ info: NodeInfo?, _ a: ActRequest, _ w: WindowInfo, _ lease: Lease) -> MenuOpening? {
    guard let element, let info, case .ref? = a.target, [.press, .click, .action].contains(a.op) else { return nil }
    if a.op == .action, a.action.flatMap({ AXTree.resolveAction($0, in: info.actions) }) == "AXCancel" { return nil }
    let depth: Int
    switch info.role {
    case "AXMenuBarItem": depth = 0
    case "AXMenuItem":
      guard platform.children(element).contains(where: { platform.box($0)?.role == "AXMenu" }), let above = menusAbove(element) else { return nil }
      depth = above
    default: return nil
    }
    let front = leases.foregroundLease
    let key = OpenedMenus<P.Element>.Key(lease: lease.id, item: element)
    let fresh = openedMenus.pressing(key, depth: depth, statusItem: w.systemChrome, hold: front?.agent.id == lease.agent.id ? front?.id : nil,
                                     agent: lease.agent.id, now: now())
    return MenuOpening(key: key, fresh: fresh)
  }

  /// How many menus are open above an item of a menu that hangs from the menu bar, and nil for one that does not.
  private func menusAbove(_ e: P.Element) -> Int? {
    var depth = 0, current = e
    for _ in 0..<15 {
      guard let parent = platform.parent(current), let role = platform.box(parent)?.role else { return nil }
      if role == "AXMenuBarItem" { return depth }
      if role == "AXMenu" { depth += 1 } else if role != "AXMenuItem" { return nil }
      current = parent
    }
    return nil
  }

  /// An act of `agent` is over. The record it wrote goes again when nothing of the act went out. A cause that was
  /// written down just before its press set out, or came while the press was going out (a stop, the person's
  /// input, the end of the lease, a lock), found no menu to close yet, or closed the menu before the press brought
  /// it up again, so the act closes the menu it opened before it answers. Then the agent's menus are looked at once.
  func menusAfterAct(_ opening: MenuOpening?, agent: String, sent: Bool) {
    if let opening {
      openedMenus.pressed(opening.key, fresh: opening.fresh, sent: sent)
      if let r = openedMenus.record(opening.key), r.live, r.cause != nil { closeHere(opening.key) }
    }
    lookAtMenus(openedMenus.idle(agent: agent))
    openedMenus.prune(now: now())
  }

  /// One look at each of `records`, which are menus that nothing is being done with. A menu that reads open is
  /// marked as seen. One that reads closed after it was seen, or after the time a menu is given to come up, is off
  /// the record: its app closed it, or a command in it was chosen. So a menu the person opens later themselves is
  /// not taken for it.
  private func lookAtMenus(_ records: [OpenedMenus<P.Element>.Record]) {
    for r in records {
      switch lookAtMenu(r).state {
      case .open: openedMenus.sawOpen(r.key)
      case .closed, .gone:
        if r.seen || now().timeIntervalSince(r.at) >= MenuClosing.settle { openedMenus.dropIdle(r.key, pressedAt: r.at) }
      case .unknown: break
      }
    }
  }

  private func lookAtMenu(_ r: OpenedMenus<P.Element>.Record) -> (state: MenuLook, menu: P.Element?) {
    let item = r.key.item
    switch platform.liveInfo(item) {
    case .gone: return (.gone, nil)
    case .denied, .unresponsive: return (.unknown, nil)
    case .ok(let info):
      // The element is something else now: nothing under it is the menu that was opened.
      guard info.role == "AXMenuBarItem" || info.role == "AXMenuItem" else { return (.gone, nil) }
    }
    for child in platform.children(item) {
      guard let box = platform.box(child), box.role == "AXMenu" else { continue }
      guard let frame = box.frame else { return (.unknown, child) }
      if frame.width != 0 || frame.height != 0 { return (.open, child) }
      return (standsInAClosedMenu(item) ? .gone : .closed, child)
    }
    // No menu under it. An item of an app's menu bar always has one, so there the app did not answer. A status
    // item has one only while its menu is up, and an item of a menu can have become a command.
    return (r.depth == 0 && !r.statusItem ? .unknown : .closed, nil)
  }

  /// Whether the menu that an item stands in reads closed. A submenu comes up only out of an open menu, so a close
  /// does not wait there for one on its way: the menu above it went a moment ago, and took it along. An item of
  /// the menu bar stands in no menu.
  private func standsInAClosedMenu(_ item: P.Element) -> Bool {
    guard let above = platform.parent(item), let box = platform.box(above), box.role == "AXMenu", let frame = box.frame else { return false }
    return frame.width == 0 && frame.height == 0
  }

  /// Closes one menu on the record with its own cancel action, and answers whether it was seen open and whether it
  /// reads closed now. It waits for an app, so it never runs where a stop or the input tap does.
  private func cancelMenu(_ r: OpenedMenus<P.Element>.Record) -> (seen: Bool, closed: Bool) {
    var look = lookAtMenu(r)
    // The press may be on its way out, or its menu on its way up. One that reads closed and was never read open is
    // looked at again for as long as a menu is given to come up, or for as long as its press is going.
    var waits = 0
    while look.state == .closed, waits < MenuClosing.settleLooks, let current = openedMenus.record(r.key), current.live, !current.seen,
          current.pressing > 0 || now().timeIntervalSince(current.at) < MenuClosing.settle {
      platform.pause(MenuClosing.settle / Double(MenuClosing.settleLooks))
      waits += 1
      look = lookAtMenu(r)
    }
    let seen = look.state == .open
    // A press of it that is still going out can bring it up yet. Whether the record ends is decided where the
    // close ends (OpenedMenus.endClose).
    if look.state == .closed || look.state == .gone { return (seen, true) }
    // Only what reads as a menu under the item that was pressed is cancelled: never a sheet, a dialog or a button.
    guard let menu = look.menu else { return (seen, false) }
    func settled() -> MenuLook {
      var state = MenuLook.unknown
      for _ in 0..<4 {
        platform.pause(0.05)
        state = lookAtMenu(r).state
        if state != .open { break }
      }
      return state
    }
    _ = platform.perform(menu, action: "AXCancel", timeout: MenuClosing.cancelLimit)
    var state = settled()
    // A menu can answer its cancel and stay up. Cancelling an item of it closes it, as it does for `choose`.
    if state == .open, let item = platform.children(menu).first(where: { child in
      platform.info(child).map { $0.role == "AXMenuItem" && $0.actions.contains("AXCancel") } ?? false
    }) {
      _ = platform.perform(item, action: "AXCancel", timeout: MenuClosing.cancelLimit)
      state = settled()
    }
    return (seen, state == .closed || state == .gone)
  }

  /// One close of one menu. False when another close of it is under way, or it is off the record.
  @discardableResult
  private func closeMenu(_ key: OpenedMenus<P.Element>.Key) -> Bool {
    guard let r = openedMenus.beginClose(key) else { return false }
    let came = cancelMenu(r)
    openedMenus.endClose(r, seen: came.seen, closed: came.closed, now: now())
    // For the helper's log: why, and what the menu read after. Never what the menu is called.
    trace("menu: \(r.cause?.rawValue ?? "release"), seen \(came.seen), closed \(came.closed)")
    return true
  }

  /// Closes one menu here and now, for an act that is ending or for a client that asks. Where another close of it
  /// is under way, its end is waited for, within a bound, and the menu is closed once more if it is still on the
  /// record then: a press that went out since that close began can have brought it up again.
  private func closeHere(_ key: OpenedMenus<P.Element>.Key) {
    if closeMenu(key) { return }
    var waits = 0
    while waits < 60, openedMenus.record(key)?.closing == true { platform.pause(0.05); waits += 1 }
    if openedMenus.record(key)?.live == true { closeMenu(key) }
  }

  /// Writes the cause on the menus that match and hands their close to a worker. The caller is a stop, the input
  /// tap or the end of a lease, and none of them waits for an app.
  private func closeMenus(_ cause: MenuCloseCause?, kind: String? = nil, where matches: (OpenedMenus<P.Element>.Record) -> Bool) {
    let keys = openedMenus.note(cause, kind: kind, where: matches)
    guard !keys.isEmpty else { return }
    spawn { [self] in for key in keys { closeMenu(key) } }
  }

  /// Screen control was stopped: every menu on the record is closed.
  public func menusStopped() { closeMenus(.stopped) { _ in true } }
  /// The person stopped one agent: the menus it opened are closed.
  public func menusStopped(agent id: String) { closeMenus(.stopped) { $0.agent == id } }
  /// A lease ended, however it did: the menus opened under it are closed, and those its agent opened while it
  /// held this lease as the foreground.
  public func menusLeaseEnded(_ lease: Lease) { closeMenus(.leaseEnded) { $0.key.lease == lease.id || $0.hold == lease.id } }
  /// The person's own input was seen (`kind`: click, key, scroll, or a pointer move that counts): every menu on the
  /// record is closed. The input itself is not held back and may have gone into the menu.
  public func menusPersonActed(kind: String) { closeMenus(.userInput, kind: kind) { _ in true } }
  /// The screen locked: every menu on the record is closed where its app answers. It unlocked: those that the
  /// lock left open are tried again.
  public func menusScreenLocked(_ locked: Bool) {
    if locked { closeMenus(.locked) { _ in true } } else { closeMenus(nil) { $0.cause == .locked } }
  }
  /// The person moved the pointer. That closes nothing: it is when the record is looked at again, from a worker,
  /// one look at a time and not more often than `MenuClosing.lookEvery`, so that a menu which closed by itself is
  /// off the record before the person's next click can open it again.
  public func menusPersonMoved() {
    guard openedMenus.lookDue(now: now()) else { return }
    spawn { [self] in lookAtMenus(openedMenus.idle()); openedMenus.lookOver() }
  }

  /// `menu_release`: closes the menus that acts under this lease opened, here and now, and says what became of
  /// them. It is asked of no lease, no stop, no lock and no pause after the person's input, since it only lets go.
  /// `released` says that the lease had a menu on the record, `seen` that one was read open, `closed` that all of
  /// them read closed now, and `cause` why the helper had closed one already, with `kind` for the person's input.
  public func releaseMenus(forLease id: String) -> JSON {
    openedMenus.prune(now: now())
    let known = openedMenus.all(lease: id)
    guard !known.isEmpty else { return ["released": false] }
    for r in known where r.live { closeHere(r.key) }
    let told = openedMenus.tell(lease: id)
    var reply: JSON = ["released": true, "seen": told.seen, "closed": told.closed]
    if let cause = told.cause {
      reply["cause"] = cause.rawValue
      if let kind = told.kind { reply["kind"] = kind }
    }
    return reply
  }
}
