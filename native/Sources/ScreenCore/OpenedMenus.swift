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
// What is written down is the outermost menu that the press brings up. A press on an item of the menu bar brings
// up the menu under it. A press on an item that has a menu under it brings that menu up, and with it every menu
// above the item that is shut: sent while the menu the item stands in is closed, it opens the menu of its item of
// the menu bar as well. So the menus above such an item are read before its press.
//  - Where an item above it is on the record of the same agent, the menus under that item are the agent's own,
//    open or shut, and the press is written on that record: one record for the whole of what the agent has open
//    under one item.
//  - Else the record is of the outermost item whose menu the press brings up: the item of the menu bar where the
//    menu the pressed item stands in is shut, and the item itself only where that menu reads open. A menu that
//    was up before the press and is on no record of this agent is not the act's: the person opened it, or
//    another agent did.
//  - Where the app does not say what is under the item, or which menus are open above it, what the press would
//    bring up cannot be written down, and the press is refused with nothing sent.
//
// Closing is the menu's own cancel action and nothing else, never a key and never an event. It goes only to an
// element that reads as a menu under the item that was written down, and only while that menu reads open or does
// not say. So it cannot press a button of a sheet or a dialog, and a menu that is not on this record is left
// alone: a context menu, the menu of a pop-up button and whatever a click at a point opened are not written down.
// Whether the menu is closed is read from the same element, so it is said of the outermost menu the press brought
// up, whose cancel takes the menus under it along. A read that the app does not answer is not a closed menu: it
// is not known, here and where the record is looked at.
//
// A menu can close with nobody telling the helper: its app closes it, or a pointer that an agent drives clicks
// somewhere else. A record of such a menu would take the menu the person opens there next for the one the act
// opened. So the record is looked at again after each act of the agent that opened it, and when the person moves
// the pointer, which is what comes before a click on the menu bar. A menu that reads closed by then is off the
// record. A move closes nothing.
//
// A record with a cause on it that a close could not end is not kept for good, for the same reason. It is tried
// again at the person's input, at most every `MenuClosing.retryEvery`, and for `MenuClosing.retryFor` from the
// end of the first close that left it there. Then it ends as not closed, wherever it is next asked after, and
// nothing more is sent to what stands under its item: not for a cause, not for a client that asks, and not by a
// close that was under way. Under a locked screen no such time runs. Nobody opens a menu there, so what a lock
// leaves open is tried again at the unlock, however long the lock lasted. A press of the item that sets out makes
// the menu the agent's own once more: the time stops, and starts anew with the next close that leaves it there.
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
//  - A menu that will not close. After `MenuClosing.retryFor` of closes that failed it stays up, and whoever asks
//    is told once that it is not closed.
//  - The person's own menu at the same place, while a record lives. A menu they open under an item whose record
//    is still there is taken for the one the act opened, and is closed at their next key or click.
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
  /// How often at most a menu that a close has been tried on is tried again at the person's input.
  public static let retryEvery: TimeInterval = 1
  /// How long a menu that a close left on the record is still tried. After that its record ends as not closed, and
  /// nothing is sent to what stands at that place: by then it can be a menu the person opened.
  public static let retryFor: TimeInterval = 10
}

/// The record itself: each menu by the lease its press was sent under and the item that was pressed.
final class OpenedMenus<Element: Hashable> {
  struct Key: Hashable {
    let lease: String
    /// The item whose menu the press brought up outermost: an item of the menu bar, or an item of an open menu with
    /// a menu under it. It is the item that was pressed, or one above it: where the press opened the menus above
    /// it as well, or where one of them was on the agent's record already (`Runner.menuReach`).
    let item: Element
  }

  struct Record {
    let key: Key
    /// Which record this is. One that was taken back and written again for the same item is another.
    let serial: Int
    /// How many menus were open above the one under the item: none for an item of the menu bar.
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
    /// When its last close began.
    var triedAt: Date?
    /// From when its time runs (`MenuClosing.retryFor`): the end of the first close that left it on the record with
    /// a cause on it, since its item was last pressed. None while the screen is locked.
    var since: Date?
    /// Set once the menu reads closed, or once it is given up. From then the record is a note for the client that
    /// asks.
    var endedAt: Date?
    /// It was given up: its time was over, and it ended without reading closed.
    var unclosed = false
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
  ///
  /// A press of the item makes the menu the agent's own once more, whatever became of the closes before it. So
  /// the time that ran for those closes stops here.
  func pressing(_ key: Key, depth: Int, statusItem: Bool, hold: String?, agent: String, now: Date) -> Bool {
    lock.withLock {
      if var r = records[key], r.live {
        if r.cause != nil, !r.owed, !r.closing, r.pressing == 0 { r.cause = nil; r.seen = false }
        r.since = nil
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

  /// Whether a record's time is over: a close left it on the record with a cause on it `MenuClosing.retryFor` ago
  /// or longer, and its item was not pressed since. What stands at that place by then can be a menu the person
  /// opened, so nothing more is sent there. A clock that was set back counts as over: how long ago that close was
  /// cannot be told then.
  static func over(_ r: Record, now: Date) -> Bool {
    guard let since = r.since else { return false }
    return now < since || now.timeIntervalSince(since) >= MenuClosing.retryFor
  }

  /// Ends a record whose time is over, as not closed, and says whether it did. It ended when its time was over,
  /// not when that was found out, so what became of it is kept no longer for having been found late. A close that
  /// is under way ends its record itself (`endClose`).
  private static func giveUp(_ r: inout Record, now: Date) -> Bool {
    guard r.live, !r.closing, over(r, now: now), let since = r.since else { return false }
    r.owed = false; r.unclosed = true
    r.endedAt = min(now, since.addingTimeInterval(MenuClosing.retryFor))
    return true
  }

  /// Writes `cause` on every menu still on the record that `matches` and has none, and answers with all that
  /// match, the outermost first. With no cause it only finds them. Each of them is owed a close from then on,
  /// until one begins (`beginClose`): whoever asks hands the close to a worker, which starts a moment later.
  ///
  /// A record whose time is over ends here, whatever the cause, and is among none of them. The person's input
  /// is a cause many times over, so on a menu that has a cause on it already it sets off a close within bounds
  /// of its own. While a close of that menu is owed or under way, their input asks for no other: that close
  /// stands for it. And a close is tried again at their input at most every `MenuClosing.retryEvery`. A menu with
  /// no cause on it takes theirs whatever is being done with it, a close that a client asked for included: the
  /// input may have gone into the menu, and whoever asks is told so.
  func note(_ cause: MenuCloseCause?, kind: String?, now: Date, where matches: (Record) -> Bool) -> [Key] {
    lock.withLock {
      var hit: [Record] = []
      for (key, var r) in records where r.live {
        if Self.over(r, now: now) {
          // One with a close under way is ended by that close (`endClose`).
          if Self.giveUp(&r, now: now) { records[key] = r }
          continue
        }
        guard matches(r) else { continue }
        if cause == .userInput, r.cause != nil {
          if r.owed || r.closing { continue }
          if let tried = r.triedAt, now.timeIntervalSince(tried) < MenuClosing.retryEvery { continue }
        }
        if r.cause == nil, let cause { r.cause = cause; r.kind = kind }
        r.owed = true
        records[key] = r
        hit.append(r)
      }
      return Self.ordered(hit).map(\.key)
    }
  }

  /// Takes the close of a menu, unless one is under way, the menu is off the record or its time is over. Every
  /// cancel begins here, so none begins on a record whose time is over, whoever asks for it: such a record ends
  /// here instead. A close that was owed is owed no longer: it begins here, or the one under way stands for it.
  func beginClose(_ key: Key, now: Date) -> Record? {
    lock.withLock {
      guard var r = records[key], r.live else { return nil }
      if Self.giveUp(&r, now: now) { records[key] = r; return nil }
      r.owed = false
      let taken = !r.closing
      r.closing = true
      if taken { r.triedAt = now }
      records[key] = r
      return taken ? r : nil
    }
  }

  /// Whether the close that `taken` stands for may send a cancel now: the record is still the one it began with,
  /// and its time is not over. A close waits for its app, so it asks right before each cancel it sends.
  func mayCancel(_ taken: Record, now: Date) -> Bool {
    lock.withLock {
      guard let r = records[taken.key], r.live, r.serial == taken.serial else { return false }
      return !Self.over(r, now: now)
    }
  }

  /// The close that `taken` stands for is over (`taken` is what `beginClose` gave). The record ends when the menu
  /// reads closed, unless a press of the item is going out, or one came to its end since this close began. Such
  /// a press can bring the menu up after the close's last look, so the record stays as it is, with its cause, and
  /// the act that sends the press closes the menu as it ends. A record that was written since for the same item
  /// is not the one this close began with, and is left as it is.
  ///
  /// A record with a cause on it that this close leaves where it is has `MenuClosing.retryFor` from here, unless
  /// its time runs already or a press of its item is going out: the act that sends that press closes the menu as
  /// it ends, and the time starts with that close. Under a locked screen (`locked`) no time runs, and the one
  /// that ran stops: nobody opens a menu there, and what the lock leaves open is tried again at the unlock.
  func endClose(_ taken: Record, seen: Bool, closed: Bool, now: Date, locked: Bool = false) {
    lock.withLock {
      guard var r = records[taken.key], r.serial == taken.serial else { return }
      r.closing = false
      r.seen = r.seen || seen
      if closed, r.pressing == 0, r.pressEnded == taken.pressEnded { r.endedAt = now }
      else if locked { r.since = nil }
      else if r.since == nil, r.cause != nil, r.pressing == 0 { r.since = now }
      _ = Self.giveUp(&r, now: now)
      records[taken.key] = r
    }
  }

  /// What a client is told of a lease's menus, once: what is told of a menu that is closed is forgotten with it,
  /// and so is what is told of one that was given up. A cause that closed a menu before the lease last pressed
  /// one open is no news of the menus it has now. A menu that was given up is: it may still be up.
  func tell(lease: String) -> Told {
    lock.withLock {
      let mine = Self.ordered(records.values.filter { $0.key.lease == lease })
      var told = Told()
      guard let latest = mine.map(\.at).max() else { return told }
      for r in mine {
        if let ended = r.endedAt, r.cause != nil, ended < latest, !r.unclosed { continue }
        if r.seen { told.seen = true }
        if r.live || r.unclosed { told.closed = false }
        if told.cause == nil, let cause = r.cause { told.cause = cause; told.kind = r.kind }
      }
      for r in mine where !r.live { records[r.key] = nil }
      return told
    }
  }

  /// Ends the records whose time is over, and forgets what became of the menus nobody asked after.
  func prune(now: Date) {
    lock.withLock {
      for (key, var r) in records {
        if Self.giveUp(&r, now: now) { records[key] = r }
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
    /// The item is gone, or is no item of a menu any more: nothing is up under it, and nothing can come up.
    case gone
  }

  /// What a press on an item with a menu under it would bring up, as the menus above the item read before it.
  enum MenuReach {
    /// The item hangs from no item of the menu bar: it stands in a context menu or in the menu of a pop-up button.
    case elsewhere
    /// The app did not say which menus are open above the item: one of them did not answer, or does not say where
    /// it is.
    case unread
    /// The item to write down: the outermost one whose menu is the agent's own or comes up with the press, and how
    /// many menus are open above that one.
    case from(P.Element, depth: Int)
  }

  /// Writes down the menu an act is about to open, and answers with its record. Only a press, a click or an action
  /// on a ref counts, on an item of the menu bar or on an item of a menu that has a menu under it and hangs from
  /// the menu bar. A cancel opens nothing. A context menu and the menu of a pop-up button hang from no item of the
  /// menu bar, and a click at a point names no element: none of those is written down.
  ///
  /// The record is of the outermost menu the press brings up (menuReach): for an item of a shut menu that is the
  /// menu of an item above it. What cannot be written down is not opened: where the app does not say what is
  /// under the item, or which menus are open above it, this throws, before anything is sent.
  func menuOpening(_ element: P.Element?, _ info: NodeInfo?, _ a: ActRequest, _ w: WindowInfo, _ lease: Lease) throws -> MenuOpening? {
    guard let element, let info, case .ref? = a.target, [.press, .click, .action].contains(a.op) else { return nil }
    if a.op == .action, a.action.flatMap({ AXTree.resolveAction($0, in: info.actions) }) == "AXCancel" { return nil }
    var item = element, depth = 0
    switch info.role {
    case "AXMenuBarItem": break
    case "AXMenuItem":
      // A command has nothing under it. An app that does not say what is under an item has not said that.
      guard let under = platform.glance(element)?.children.map({ platform.box($0)?.role }), !under.contains(where: { $0 == nil }) else {
        throw menuUnread(info, a, w)
      }
      guard under.contains("AXMenu") else { return nil }
      switch menuReach(of: element, agent: lease.agent.id) {
      case .elsewhere: return nil
      case .unread: throw menuUnread(info, a, w)
      case .from(let outermost, let above): item = outermost; depth = above
      }
    default: return nil
    }
    let front = leases.foregroundLease
    let key = OpenedMenus<P.Element>.Key(lease: lease.id, item: item)
    let fresh = openedMenus.pressing(key, depth: depth, statusItem: w.systemChrome, hold: front?.agent.id == lease.agent.id ? front?.id : nil,
                                     agent: lease.agent.id, now: now())
    return MenuOpening(key: key, fresh: fresh)
  }

  /// A press on an item with a menu under it opens that menu, and with it every menu above the item that is shut:
  /// sent while the menu the item stands in is closed, it brings up the menu of its item of the menu bar and all
  /// between. So the menus above the item are read before the press, each with the item it hangs from, up to the
  /// item of the menu bar.
  ///  - Where an item above is on the agent's record, the menus under it are the agent's own, open or shut: the
  ///    press is written on that record, the outermost one. So a cause that closes the agent's menu while a press
  ///    in it is going out finds that press on the record of the menu it then brings up again.
  ///  - Else the look decides. Where the menu the item stands in reads open, somebody else has it open (the
  ///    person, another agent): the press opens what is under the item and nothing above it, and the item itself
  ///    is written down. Where it reads shut, the item it hangs from is looked at in the same way. A menu is up
  ///    only out of open menus, so the first open one ends the look.
  private func menuReach(of e: P.Element, agent: String) -> MenuReach {
    // From the menu the item stands in up to the one under the item of the menu bar: each with where it is, and
    // the item it hangs from.
    var above: [(frame: CGRect?, item: P.Element)] = []
    var frame: CGRect??   // the menu passed last, until the item it hangs from is reached
    var current = e, reached = false
    for _ in 0..<15 {
      guard let parent = platform.parent(current), let box = platform.box(parent) else { return .unread }
      switch box.role {
      case "AXMenu": frame = .some(box.frame)
      case "AXMenuItem", "AXMenuBarItem":
        if let passed = frame { above.append((passed, parent)); frame = nil }
        reached = box.role == "AXMenuBarItem"
      default: return .elsewhere
      }
      if reached { break }
      current = parent
    }
    guard reached, !above.isEmpty else { return .unread }
    let own = Set(openedMenus.live(agent: agent).map(\.key.item))
    if let outermost = above.lastIndex(where: { own.contains($0.item) }) {
      return .from(above[outermost].item, depth: above.count - outermost - 1)
    }
    var written = e
    for (index, level) in above.enumerated() {
      guard let place = level.frame else { return .unread }
      if place.width != 0 || place.height != 0 { return .from(written, depth: above.count - index) }
      written = level.item
    }
    return .from(written, depth: 0)
  }

  /// The refusal for a press on an item with a menu under it where the app did not say what such a press would
  /// bring up. Nothing was sent, and the same call may be sent again.
  private func menuUnread(_ info: NodeInfo, _ a: ActRequest, _ w: WindowInfo) -> ScreenError {
    var what = "the item"
    if case let .ref(r)? = a.target { what = r }
    let name = info.label.isEmpty ? "" : " \"\(AXTree.clean(info.label, 40))\""
    return ScreenError(.timeout, "\(what) (\(AXTree.shortRole(info.role))\(name)) may open a menu, and \(w.app) did not say what is under it or which menus are open above it, so the menus a press would bring up could not be written down; nothing was pressed. The app may be busy: send the call again",
                       retryable: true, extra: ["reason": "menu_unread"])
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
    // What is under the item, read so that no answer is told apart from nothing there: an app too busy to say
    // has not said that the menu is gone. The same holds for each thing under it.
    guard let under = platform.glance(item)?.children else { return (.unknown, nil) }
    for child in under {
      guard let box = platform.box(child) else { return (.unknown, nil) }
      guard box.role == "AXMenu" else { continue }
      guard let frame = box.frame else { return (.unknown, child) }
      if frame.width != 0 || frame.height != 0 { return (.open, child) }
      // Closed, whatever the menu its item stands in reads: a press on an item of a shut menu brings the menus
      // above it up as well, so a menu on its way up is waited for there as anywhere (cancelMenu).
      return (.closed, child)
    }
    // No menu under it, and the app said so. An item of an app's menu bar always has one, so that is taken for no
    // answer all the same. A status item has one only while its menu is up, and an item of a menu can have become
    // a command.
    return (r.depth == 0 && !r.statusItem ? .unknown : .closed, nil)
  }

  /// Closes one menu on the record with its own cancel action, and answers whether it was seen open and whether it
  /// reads closed now. It waits for an app, so it never runs where a stop or the input tap does. And since it
  /// waits, it asks right before each cancel whether the record's time is over by now (OpenedMenus.mayCancel):
  /// past that, what stands under the item can be a menu the person opened, and nothing is sent to it.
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
    guard openedMenus.mayCancel(r, now: now()) else { return (seen, false) }
    _ = platform.perform(menu, action: "AXCancel", timeout: MenuClosing.cancelLimit)
    var state = settled()
    // A menu can answer its cancel and stay up. Cancelling an item of it closes it, as it does for `choose`.
    if state == .open, let item = platform.children(menu).first(where: { child in
      platform.info(child).map { $0.role == "AXMenuItem" && $0.actions.contains("AXCancel") } ?? false
    }), openedMenus.mayCancel(r, now: now()) {
      _ = platform.perform(item, action: "AXCancel", timeout: MenuClosing.cancelLimit)
      state = settled()
    }
    return (seen, state == .closed || state == .gone)
  }

  /// One close of one menu. False when another close of it is under way, or it is off the record.
  @discardableResult
  private func closeMenu(_ key: OpenedMenus<P.Element>.Key) -> Bool {
    guard let r = openedMenus.beginClose(key, now: now()) else { return false }
    let came = cancelMenu(r)
    openedMenus.endClose(r, seen: came.seen, closed: came.closed, now: now(), locked: platform.isLocked())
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
  /// tap or the end of a lease, and none of them waits for an app: it takes the table's lock once and returns.
  /// Where no close is owed, no worker is handed anything: nothing is on the record, the time of what was there
  /// is over, or a close that is owed or was tried a moment ago stands for the person's input (`OpenedMenus.note`).
  private func closeMenus(_ cause: MenuCloseCause?, kind: String? = nil, where matches: (OpenedMenus<P.Element>.Record) -> Bool) {
    let keys = openedMenus.note(cause, kind: kind, now: now(), where: matches)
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
  /// record is closed. The input itself is not held back and may have gone into the menu. Under a locked screen
  /// it is no cause: what they type there is for the lock screen, the lock was the cause, and an app that did not
  /// answer it is asked at the unlock.
  public func menusPersonActed(kind: String) {
    guard !platform.isLocked() else { return }
    closeMenus(.userInput, kind: kind) { _ in true }
  }
  /// The screen locked: every menu on the record is closed where its app answers. It unlocked: those that the
  /// lock left open are tried again, whichever cause was written on them first. No time ran for them under the
  /// lock (`OpenedMenus.endClose`), however long it lasted.
  public func menusScreenLocked(_ locked: Bool) {
    if locked { closeMenus(.locked) { _ in true } } else { closeMenus(nil) { $0.cause != nil } }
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
