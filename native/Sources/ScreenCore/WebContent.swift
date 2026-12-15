// Web content in the accessibility tree: when a Chromium or Electron app is asked for its pages, how long a page
// is waited for, and what a read says when a window's page is not there.
//
// Those apps build the accessibility tree of a page only while an assistive client has asked for it, through a flag
// on the application element. The flag can be lowered again while the app runs, by the app or by another process,
// and the page then leaves the tree at once though it is still drawn: a read finds the app's own controls and
// nothing of the page. So the flag is looked at before each read and before an act looks its target up, never taken
// as asked once and for all. A flag found off is written again, and for a bounded time after a write the page is
// waited for. The decisions are here, under test; the attribute reads and writes are the app target's
// (WebContentHost).
import CoreGraphics
import Foundation

/// What is asked of a live app. The app target answers through the application element's accessibility attributes
/// and a look into the window's tree; a test answers from memory.
public protocol WebContentHost: AnyObject {
  /// Whether the process is a Chromium browser or an Electron app: the kinds that build a page's tree on request.
  /// No other app is asked anything or written to.
  func buildsPagesOnRequest(pid: Int32) -> Bool
  /// Whether the flag reads true on the application element. False when it is off, unsupported or not answered.
  func isOn(_ flag: WebContent.Flag, pid: Int32) -> Bool
  /// Whether the app says the flag can be written.
  func isSettable(_ flag: WebContent.Flag, pid: Int32) -> Bool
  /// Writes the flag true. The app's answer is not kept: Chrome answers an error and turns the flag on all the same.
  func turnOn(_ flag: WebContent.Flag, pid: Int32)
  /// Whether the window's tree holds a web area now (WebContent.probe).
  func page(in window: WindowInfo) -> WebContent.Probe
}

public enum WebContent {
  /// The two flags an app takes the request by. The manual one has no side effect, and is used where the app lets
  /// it be written and then shows it on. The enhanced one slows Electron's window animations, and is used only
  /// where the manual one does not work.
  public enum Flag: String {
    case manual = "AXManualAccessibility"
    case enhanced = "AXEnhancedUserInterface"
  }

  /// How long after a write the page is waited for. Chrome acts on a write of its flag two seconds later, and its
  /// page was seen back in the tree between 2.3 and 3.2 seconds after one (not yet at 1.3), so the bound leaves
  /// most of a second beyond that. It is a bound and not a rest: the wait ends when the page is there.
  public static let settle: TimeInterval = 4
  /// How long the wait rests between two looks at the tree.
  public static let step: TimeInterval = 0.25

  /// What one look did.
  public struct Look: Equatable {
    /// The app is a Chromium browser or an Electron app. False: nothing was read and nothing was written.
    public var applies = false
    /// This look wrote a flag: the app had not been asked yet, or its flag had fallen since.
    public var asked = false
    /// A flag was written within the last `settle` seconds, by this look or one before it, so the page was looked
    /// for and, while it was not there, waited for.
    public var settling = false
    /// Whether the window had a page when the look ended. Nil when the look did not check: no write was recent.
    public var page: Bool?
    /// How long the look waited for the page.
    public var seconds: TimeInterval = 0
    public init(applies: Bool = false, asked: Bool = false, settling: Bool = false, page: Bool? = nil, seconds: TimeInterval = 0) {
      self.applies = applies; self.asked = asked; self.settling = settling; self.page = page; self.seconds = seconds
    }
  }

  /// What a bounded look for a web area found. `absent`: all of the tree was seen, and it holds none. `unknown`:
  /// the look stopped before it had seen all of the tree outside pages, or an element did not answer, so the
  /// window may have a page all the same.
  public enum Probe: Equatable { case found, absent, unknown }

  /// The most elements one look for a web area reads, and how many levels down it goes.
  public static let probeElements = 800
  public static let probeDepth = 24

  /// Whether a web area lies under `root`, level by level from the top: a browser's page sits a few levels below
  /// its window, beside the toolbar and the tabs, so the look ends before it would go into a page. It reads each
  /// element's role and children and nothing else. `role` and `children` answer nil for an element that did not
  /// say: what such an element holds is not known, so the answer is never `absent` then.
  public static func probe<E>(root: E, maxElements: Int = probeElements, maxDepth: Int = probeDepth,
                              role: (E) -> String?, children: (E) -> [E]?) -> Probe {
    var level = [root], read = 0, depth = 0, whole = true
    while !level.isEmpty {
      var next: [E] = []
      for e in level {
        read += 1
        if read > maxElements { return .unknown }
        guard let r = role(e) else { whole = false; continue }
        if r == "AXWebArea" { return .found }
        guard let kids = children(e) else { whole = false; continue }
        if depth < maxDepth { next += kids } else if !kids.isEmpty { whole = false }
      }
      level = next; depth += 1
    }
    return whole ? .absent : .unknown
  }

  /// The most elements the look for a web area under a point reads, and how many levels down it goes.
  public static let pointElements = 200
  public static let pointDepth = 12

  /// Whether a web area lies under `root` and covers `point`, for a tree that the look above could not see all of.
  /// The way down goes level by level and follows only what covers the point, so the tabs and the bookmarks beside
  /// a page are not read through, however many they are: a browser's page sits a few levels below its window and
  /// fills the middle of it. It ends at the first web area and reads nothing of the page. An element that reports
  /// no frame is followed, since nothing rules it out, and one that does not answer is not gone into. False says
  /// only that none was found within the bounds: a page may lie elsewhere in the window, or deeper.
  public static func pageCovers<E>(_ point: CGPoint, under root: E, maxElements: Int = pointElements, maxDepth: Int = pointDepth,
                                   box: (E) -> (role: String, frame: CGRect?)?, children: (E) -> [E]) -> Bool {
    var level = [root], read = 0
    for _ in 0..<maxDepth {
      var next: [E] = []
      for above in level {
        for child in children(above) {
          read += 1
          if read > maxElements { return false }
          guard let seen = box(child), seen.frame?.contains(point) != false else { continue }
          if seen.role == "AXWebArea" { return true }
          next.append(child)
        }
      }
      if next.isEmpty { return false }
      level = next
    }
    return false
  }

  /// Why the page of a browser's or an Electron app's window is not in a read of the window.
  public enum Missing: Equatable {
    /// The app was not giving its pages to accessibility. It was asked, and the page had not come into the tree
    /// when the wait ended: the same read may find it.
    case asked
    /// The app's flag is on and the window is not showing. A window that is hidden keeps a page it has, and gets
    /// none built while it stays hidden (one that lost its page when the flag fell, or loaded one out of sight), so
    /// the same read would find the same. `covered`: other windows hide all of it; false: it is not on screen at
    /// all.
    case hidden(covered: Bool)
    /// The window is not showing, and whether its page is in the tree is not known: the look for a web area could
    /// not see all of the tree, and found none under the middle of the window. Said only to an act that would send
    /// text to wherever the keyboard is (missingBeforeText). A read is never given this: `missing` says nothing of
    /// a tree it could not see all of, since the window may have its page. `covered` as for `hidden`.
    case unseen(covered: Bool)

    /// The reason as a caller reads it: `page_asked`, `page_hidden` as for a point that cannot be placed in a page
    /// that is not showing, or `page_unknown`.
    public var reason: String {
      switch self {
      case .asked: return "page_asked"
      case .hidden: return "page_hidden"
      case .unseen: return "page_unknown"
      }
    }
    /// Whether the same read may find the page.
    public var retryable: Bool { self == .asked }
    /// The closing line of the read. Like every line that starts with an ellipsis it is no element. It says what
    /// is not there, why, and the way that works. It does not say that the window has a page: that is not known
    /// while none is in the tree.
    public func note(app: String) -> String {
      switch self {
      case .asked:
        return "… no page in this read: \(app) was not giving its pages to accessibility and has been asked for them; read again\n"
      case .hidden(let covered):
        let why = covered ? "other windows cover this window" : "this window is not on screen"
        let way = covered ? "show part of the window" : "bring the window on screen"
        return "… no page in this read: \(why), and \(app) does not build a page's accessibility tree while its window is not showing; \(way), or read the page over DevTools\n"
      case .unseen(let covered):
        let why = covered ? "other windows cover this window" : "this window is not on screen"
        let way = covered ? "show part of the window" : "bring the window on screen"
        return "… no page in this read: \(why), and its accessibility tree could not be looked through to its end, so whether a page of \(app) is in it is not known; \(way), or read the page over DevTools\n"
      }
    }
    /// A read's text with the closing line after it, where the line fits in what the text leaves of `maxBytes`: a
    /// read gives no more text than it was asked for. Where it does not fit, the reply still says why (`json`).
    public func closing(_ text: String, app: String, maxBytes: Int) -> String {
      let line = note(app: app)
      return text.utf8.count + line.utf8.count <= maxBytes ? text + line : text
    }
    /// What the reply carries beside the line.
    public var json: JSON { ["reason": reason, "retryable": retryable] }
    /// Why text that names no element is not sent into the window. Such text goes to whatever has the keyboard,
    /// and a password field is told by reading that element. With the page out of the tree the field that has the
    /// keyboard is out of it too: the look that would stop the text cannot see it, and that is not a look that saw
    /// no password field. `held`: what was kept back, as a refusal says it ("nothing was typed").
    public func unseenKeyboard(app: String, window: UInt32, held: String) -> String {
      let unseen = "so the field that has the keyboard cannot be read, and it may be a password field; \(held)"
      switch self {
      case .asked:
        return "\(app) was not giving its pages to accessibility and has been asked for them, and the page of window \(window) is not in the tree yet, \(unseen). Send it again, when the page may be there, or read the window first"
      case .hidden(let covered):
        let why = covered ? "other windows cover window \(window)" : "window \(window) is not on screen"
        let way = covered ? "Show part of the window" : "Bring the window on screen"
        return "\(why), and \(app) does not build a page's accessibility tree while its window is not showing, \(unseen). \(way), or act on the page over DevTools"
      case .unseen(let covered):
        let why = covered ? "other windows cover window \(window)" : "window \(window) is not on screen"
        let way = covered ? "Show part of the window" : "Bring the window on screen"
        return "\(why), and whether its page is in the accessibility tree is not known: \(app) builds no page's tree while a window is not showing, and the look for a page could not see all of this window's tree (too many elements beside the page, or one that did not answer) and found none under the middle of it. So the field that has the keyboard may be out of the tree, and it may be a password field; \(held). \(way), or read the window and send the text to the field by its ref"
      }
    }
  }

  /// Why a whole-window read of a Chromium or Electron app's window has no page, as far as the helper can know.
  /// Nil when the read met a page, when the window may have one that the bounded look did not reach, and when
  /// nothing here explains it: a window that is showing and has no page says nothing new, since a page that is
  /// missing and a window that never had one look the same. `metPage`: the read's own walk came to a web area.
  /// `probe` and `covered` are asked only when the answer depends on them. `covered` goes by window frames, which
  /// cannot tell a window that is seen through, so it is asked only once the tree is known to hold no page.
  ///
  /// A page that was just asked for is told apart from one that is hidden: right after a write the helper cannot
  /// know that the page will stay out, so that read says to read again, and the next one says what hides it.
  public static func missing(look: Look, metPage: Bool, onscreen: Bool, probe: () -> Probe, covered: () -> Bool) -> Missing? {
    guard look.applies, !metPage, look.page != true, probe() == .absent else { return nil }
    if look.asked || look.settling { return .asked }
    if !onscreen { return .hidden(covered: false) }
    return covered() ? .hidden(covered: true) : nil
  }

  /// Why text that names no element may not be sent into a window of a Chromium or Electron app: what `missing`
  /// answers where the look for a web area saw all of the tree, and an answer where it could not. A read says
  /// nothing then, since the window may have its page. An act that sends text to wherever the keyboard is cannot
  /// leave it at that: with the page out of the tree a password field that has the keyboard is not seen, and a look
  /// that could not finish is not a look that found the page. So `middle` is asked: whether a web area lies under
  /// the middle of the window (pageCovers), a second look that does not read through what lies beside a page. A
  /// web area there shows that the window's page is in the tree, and nothing is said. Without one the answer goes
  /// by what can keep a page out of the tree, as `missing` does: `asked` right after the app was asked, when the
  /// same call may find the page; `unseen` for a window that is not showing, which may have kept its page or have
  /// none built; and nothing for a window that is showing while the app gives its pages, since a page it has is in
  /// the tree then. `middle` and `covered` are asked only when the answer depends on them.
  public static func missingBeforeText(look: Look, onscreen: Bool, probe: () -> Probe, middle: () -> Bool, covered: () -> Bool) -> Missing? {
    guard look.applies, look.page != true else { return nil }
    let whole = probe()
    if whole == .found || (whole == .unknown && middle()) { return nil }
    if look.asked || look.settling { return .asked }
    let seen = whole == .absent
    if !onscreen { return seen ? .hidden(covered: false) : .unseen(covered: false) }
    guard covered() else { return nil }
    return seen ? .hidden(covered: true) : .unseen(covered: true)
  }
}

/// Asks Chromium and Electron apps for their pages. It keeps, by process, when a flag was last written and which
/// flags the app did not show on after a write, and nothing that says "asked": every look reads the flags again.
public final class WebContentGate<Host: WebContentHost> {
  public let host: Host
  /// Seconds on a clock that never runs backwards, and a rest of so many seconds. A test replaces both.
  public var now: () -> TimeInterval = { ProcessInfo.processInfo.systemUptime }
  public var pause: (TimeInterval) -> Void = { if $0 > 0 { Thread.sleep(forTimeInterval: $0) } }

  private struct Record {
    var writtenAt: TimeInterval?
    var manualSettable: Bool?
    /// Flags that were written and did not read on afterwards. Such a flag cannot be seen to fall, so it is
    /// written once and never again.
    var notShown: Set<WebContent.Flag> = []
  }
  private var records: [Int32: Record] = [:]
  private let lock = NSLock()

  public init(host: Host) { self.host = host }

  /// Before a read of `w`, or before an act looks its target up in it. An app that is neither Chromium nor Electron
  /// is left alone. Otherwise the app's flags are read, and one is written when none is on. After a write, this
  /// look's or an earlier one's that is less than `WebContent.settle` old, the window's page is looked for every
  /// `WebContent.step` until it is there or that time is up, and a page that had to be waited for gets one more
  /// step to fill. So a look costs the flag reads when the app is still giving its pages, and waits only after a
  /// write. `awaitPage` false asks without waiting, for a read that needs no page (a menu bar).
  public func look(_ w: WindowInfo, awaitPage: Bool = true) -> WebContent.Look {
    guard host.buildsPagesOnRequest(pid: w.pid) else { return WebContent.Look() }
    var look = WebContent.Look(applies: true)
    look.asked = ask(w.pid)
    guard awaitPage, let written = lock.withLock({ records[w.pid]?.writtenAt }) else { return look }
    let start = now(), deadline = written + WebContent.settle
    guard start < deadline else { return look }
    look.settling = true
    var found = host.page(in: w) == .found, rests = 0
    // The count bounds the wait as the clock does, whatever the clock answers.
    let most = Int((WebContent.settle / WebContent.step).rounded(.up))
    while !found, rests < most {
      let left = deadline - now()
      guard left > 0 else { break }
      pause(min(WebContent.step, left)); rests += 1
      found = host.page(in: w) == .found
    }
    if found, rests > 0 { pause(WebContent.step) }
    look.page = found
    look.seconds = now() - start
    return look
  }

  /// Reads the app's flags and writes one when none is on, by the rules that held when this was done once per
  /// process: a flag already true is not written, the manual flag is written where the app lets it be and counts
  /// when it then reads on, and the enhanced flag is written only when the manual one did not work. True when a
  /// flag was written and may bring the page.
  private func ask(_ pid: Int32) -> Bool {
    if host.isOn(.manual, pid: pid) { return false }
    var record = lock.withLock { records[pid] ?? Record() }
    defer { lock.withLock { records[pid] = record } }
    if !record.notShown.contains(.manual) {
      let settable = record.manualSettable ?? host.isSettable(.manual, pid: pid)
      record.manualSettable = settable
      if settable {
        host.turnOn(.manual, pid: pid)
        if host.isOn(.manual, pid: pid) { record.writtenAt = now(); return true }
        record.notShown.insert(.manual)
      }
    }
    if host.isOn(.enhanced, pid: pid) || record.notShown.contains(.enhanced) { return false }
    host.turnOn(.enhanced, pid: pid)
    if !host.isOn(.enhanced, pid: pid) { record.notShown.insert(.enhanced) }
    record.writtenAt = now()
    return true
  }
}
