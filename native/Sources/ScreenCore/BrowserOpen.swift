// A web page in a browser window of an agent's own: which browsers can be asked for one, what is asked of them,
// and how the window that came of it is told from every other window. What is asked of a browser is behind
// `BrowserScripting` and what is read of the desktop behind `BrowserDesk`, so the rule is tested on fakes.
// Sources/clara-screen binds both to macOS.
//
// The rule in short. Permission is settled before anything is sent, by a request that carries no command. The
// process's windows are listed, the browser is asked for a window, and the windows are listed again. The new
// window is the agent's only when the browser itself points at it. The Safari family is asked for a document on
// the page and, at once, for the number of its front window, which is the window's own number: exactly one window
// must be new, and it must be that one. The Chromium family is asked for an empty window and answers with its own
// id of it: the bounds it gives for that id must be the frame of exactly one new window, and only then is the page
// sent into it. Anything else, once a request went out, is `open_url_unconfirmed`: a window may be open, it is
// nobody's, and nothing is recorded.
//
// A window is new when the window server did not have it before, on any desktop, and it is one a person would call
// a window of the browser (`DeskWindow.real`). A window an agent opened is in the person's own browser, so the
// person can land in it: while they are using it, no page is sent into it.
//
// A browser may come in front of the person's app when it makes a window. By its source the Chromium family does:
// it shows the window by activating itself. So without `activate` that family is asked for a window only while the
// person is idle, whatever app they are in, and the request for a window is announced first (`watchFront`), so
// that whoever runs the opener can watch for the browser and give the front back.
//
// An agent that holds the foreground works in front, with input that goes to whatever has the keyboard, and while
// the foreground is held nothing watches for an app that comes forward by itself. So an agent that holds the
// foreground counts as the person does: without `activate` the Chromium family is asked for no window while any
// agent holds it, and the Safari family is asked for none while that browser is the app in front, where a new
// window comes up in front of the one that has the keyboard. The caller's own hold counts too: a caller that
// holds the foreground asks for the front on purpose, with `activate`. And with `activate` no browser is asked
// for anything while another agent holds the foreground.
//
// A hold is asked about first of all (`heldBack`), before macOS is asked whether the helper may control the
// browser, which can put a question to the person: nobody is asked about a page that a hold refuses. Whoever
// asks a person to approve a page asks the same question before they do.
//
// The app in front is read anew each time the person or a hold is asked about, and for the last time right
// before the request for a window goes out. When macOS names no app as the one in front, nothing says that the
// browser is behind: a new window waits then as it does in a browser that is in front, and no window is moved.
//
// Putting a window in front of the browser's others goes through the system's own ordering. By a note in the same
// source that ordering makes the window the key one and lays it over the windows of every app, whether or not the
// browser is the app in front. So the person's window is put back in front of the new one only in a browser that
// was the app in front at that last look and still is, and only while it lies directly behind the new one: with
// another window in between, somebody has changed the order since, and what they put in front stays there. Any
// other browser keeps the order it has, with the new window first, and the reply says so. One that is the app in
// front once the window is made, and was behind another app at the last look, came forward: by itself, or by
// somebody's hand in that moment. Nothing says which. The window behind the new one had the keyboard only in the
// second case, and put in front in the first it would take the keys of whoever works in front. So nothing is
// moved. Whoever runs the opener watches for a browser that comes forward (`watchFront`) and says so, except
// while an agent holds the foreground, when nothing watches: there the opener says it itself
// (`Opened.cameForward`), so that the reply does not read as that of a browser that is behind.
//
// What a person stopped is not sent: the opener asks (`halted`) once it has its turn and again before each
// request it sends for the agent, since it may have waited for a person, for another open or for the browser in
// between.
//
// A refusal says whether anything was sent. A window of the agent's that the browser no longer has is found out
// only by asking the browser to take the page in it, so a refusal that comes after that says what went, and that
// no page was opened, where it would have said that nothing was sent (`afterGone`).
import Foundation

/// The browsers a page can be opened in. Each family has one scripting dictionary.
public enum BrowserFamily: String, Equatable {
  case safari, chromium

  private static let safariIds: Set<String> = ["com.apple.safari", "com.apple.safaritechnologypreview"]
  /// The builds that ship Chromium's dictionary, by bundle id. A browser's helper processes and the apps it
  /// installs for web pages have ids under these and are not browsers, so the channels are listed, not matched.
  private static let chromiumIds: Set<String> = [
    "com.google.chrome", "com.google.chrome.beta", "com.google.chrome.dev", "com.google.chrome.canary", "com.google.chrome.for.testing",
    "org.chromium.chromium",
    "com.microsoft.edgemac", "com.microsoft.edgemac.beta", "com.microsoft.edgemac.dev", "com.microsoft.edgemac.canary",
    "com.brave.browser", "com.brave.browser.beta", "com.brave.browser.nightly",
  ]

  /// Bundle ids compare without regard to case, as macOS compares them.
  public static func of(bundle: String) -> BrowserFamily? {
    let id = bundle.lowercased()
    return safariIds.contains(id) ? .safari : chromiumIds.contains(id) ? .chromium : nil
  }

  /// The browsers that work, for the refusal of one that does not.
  public static let named = "Safari and Safari Technology Preview, and of the Chromium family Google Chrome, Chromium, Microsoft Edge and Brave"
}

/// Whether this helper may send requests to a browser, as macOS has it.
public enum AutomationPermission: Equatable {
  case allowed
  /// The person said no, or macOS will not ask.
  case denied
  /// The person is being asked and has not answered within the wait.
  case unanswered
  /// The process is not there to be asked about.
  case gone
  /// macOS answered the question with an error that says neither.
  case unknown(Int)
}

/// What became of one request to a browser.
public enum ScriptFailure: Error, Equatable {
  /// Not delivered: macOS did not allow it.
  case denied
  /// Not delivered: the process is gone.
  case gone
  /// Delivered, and the browser answered with an error.
  case refused(code: Int, message: String)
  /// Whether it was delivered is not known: no answer in time, or the send failed in some other way.
  case unknown(code: Int)
  /// Delivered and answered, in a form this helper does not read.
  case unreadable(String)

  /// Whether the browser never got the request.
  var undelivered: Bool { self == .denied || self == .gone }
}

/// A browser tab as read back after creating or selecting one.
public struct TabInfo: Equatable {
  public let index: Int
  public let count: Int?
  public let url: String?
  public let title: String?
  public let selected: Bool
  public init(index: Int, count: Int? = nil, url: String? = nil, title: String? = nil, selected: Bool = true) {
    self.index = index; self.count = count; self.url = url; self.title = title; self.selected = selected
  }
}

/// What is asked of a browser. Every request goes to one process, by pid. A request throws `ScriptFailure`.
public protocol BrowserScripting {
  /// Asked without sending the browser anything. Waits up to `wait` for a person who is being asked.
  func permission(pid: Int32, wait: TimeInterval) -> AutomationPermission
  /// The browser's own id of its front window, nil when it has no window.
  func frontWindow(pid: Int32) throws -> ScriptingID?
  /// All open window ids the browser knows of, front to back.
  func windowIDs(pid: Int32) throws -> [ScriptingID]
  /// Safari family: a new document on `url`, which opens in a window of its own.
  func makeDocument(pid: Int32, url: String) throws
  /// Chromium family: a new window with no page asked for. Answers with the browser's own id of it.
  func makeWindow(pid: Int32) throws -> ScriptingID
  /// Where the browser says a window is, in global points from the top left of the main display.
  func bounds(pid: Int32, window: ScriptingID) throws -> CGRect
  /// Sends a window the browser names to `url`: its document in the Safari family, its active tab in the Chromium family.
  func navigate(pid: Int32, family: BrowserFamily, window: ScriptingID, url: String) throws
  /// Opens a new tab at the end of `window` with `url` and selects it. Returns info about the created tab when available.
  func makeTab(pid: Int32, family: BrowserFamily, window: ScriptingID, url: String) throws -> TabInfo?
  /// Reads the currently selected/active tab of `window`.
  func selectedTab(pid: Int32, family: BrowserFamily, window: ScriptingID) throws -> TabInfo?
  /// Puts a window in front of the browser's other windows. The ordering is the system's own, and a note in the
  /// Chromium source says it lays that window over the windows of every app as well, so the opener asks for it
  /// only in a browser that is the app in front, or one that is to come forward.
  func bringToFront(pid: Int32, window: ScriptingID) throws
}

public extension BrowserScripting {
  func windowIDs(pid: Int32) throws -> [ScriptingID] {
    try frontWindow(pid: pid).map { [$0] } ?? []
  }
  func makeTab(pid: Int32, family: BrowserFamily, window: ScriptingID, url: String) throws -> TabInfo? {
    throw ScriptFailure.refused(code: -1708, message: "new tab scripting is not implemented")
  }
  func selectedTab(pid: Int32, family: BrowserFamily, window: ScriptingID) throws -> TabInfo? { nil }
}

/// One window of a process, as the window server lists it.
public struct DeskWindow: Equatable {
  public let id: UInt32
  public let frame: CGRect
  /// It shows on this desktop as a window of the app.
  public let onscreen: Bool
  /// It is one a person would call a window of the app: an ordinary window of real size that is not transparent,
  /// on this desktop or another. False for what a process keeps beside its windows (buffers, placeholders, menus).
  public let real: Bool
  public init(id: UInt32, frame: CGRect, onscreen: Bool = true, real: Bool = true) {
    self.id = id; self.frame = frame; self.onscreen = onscreen; self.real = real
  }
}

/// What the opener reads of the desktop, and the little it does there itself.
public protocol BrowserDesk {
  /// Everything the window server has for a process: its windows on this desktop front to back, then the rest.
  func windows(pid: Int32) -> [DeskWindow]
  /// The app in front.
  func frontPid() -> Int32?
  /// Whether the person has used the Mac in the last few seconds.
  func userActive() -> Bool
  /// Makes a window its app's main window again and raises it. Used only for an app that is already in front.
  func raise(pid: Int32, window: UInt32)
  func pause(_ seconds: TimeInterval)
  func now() -> Date
}

public final class BrowserOpener {
  public struct Target: Equatable {
    public let pid: Int32, bundle: String, name: String, family: BrowserFamily
    public init(pid: Int32, bundle: String, name: String, family: BrowserFamily) { self.pid = pid; self.bundle = bundle; self.name = name; self.family = family }
  }
  public struct Request: Equatable {
    public let agent: String, url: String, cap: Int, reuse: Bool, activate: Bool, newTab: Bool, window: UInt32?
    public init(agent: String, url: String, cap: Int = WindowLedger.defaultCap, reuse: Bool = true, activate: Bool = false,
                newTab: Bool = false, window: UInt32? = nil) {
      self.agent = agent; self.url = url; self.cap = cap; self.reuse = reuse; self.activate = activate
      self.newTab = newTab; self.window = window
    }
  }
  public struct Opened: Equatable {
    public let window: UInt32
    /// The page went into a window the agent had already.
    public let reused: Bool
    /// The page opened in a new tab of an existing window.
    public let newTab: Bool
    /// The verified selected tab when `newTab` is true.
    public let tab: TabInfo?
    /// Whether the window that was the browser's front one is its front one again. Nil when there was none to put
    /// back, the page went into a window the agent had, or the browser was to come forward. False when it is
    /// not: the browser was not the app in front when it was asked for the window, or is not any more, so its
    /// windows were left in the order they have; the window was no longer the one directly behind the new one;
    /// or the browser did not put it back. False says nothing of where the browser is among the apps.
    public let frontRestored: Bool?
    /// An agent holds the foreground, so nothing watches for an app that comes forward, and the browser is the
    /// app in front now, with the new window in front of its others, though another app was at the last look
    /// before it was asked for the window: it came forward as it made the window, or somebody brought it forward
    /// in that moment. Nothing was put back. Never true for a browser that was to come forward, and never while
    /// nobody holds the foreground: whoever watches the front says it then (`watchFront`).
    public let cameForward: Bool
    public init(window: UInt32, reused: Bool, newTab: Bool = false, tab: TabInfo? = nil, frontRestored: Bool? = nil, cameForward: Bool = false) {
      self.window = window; self.reused = reused; self.newTab = newTab; self.tab = tab; self.frontRestored = frontRestored; self.cameForward = cameForward
    }
  }

  /// How long a person is waited for who is being asked whether the helper may control the browser.
  public var consentWait: TimeInterval = 15
  /// How long a browser that keeps opening or closing windows is waited for before anything is asked of it.
  public var settleWait: TimeInterval = 2
  /// How long the new window is looked for after the browser answered.
  public var appearWait: TimeInterval = 4
  /// How long the browser's front window is watched for after it was put back.
  public var restoreWait: TimeInterval = 1
  public var poll: TimeInterval = 0.15

  private let scripting: BrowserScripting
  private let desk: BrowserDesk
  private let ledger: WindowLedger
  /// The agent that holds a lease on a window, if any does.
  private let heldBy: (UInt32) -> String?
  private let lock = NSLock()
  private var busy: [Int32: NSLock] = [:]

  public init(scripting: BrowserScripting, desk: BrowserDesk, ledger: WindowLedger, heldBy: @escaping (UInt32) -> String?) {
    self.scripting = scripting; self.desk = desk; self.ledger = ledger; self.heldBy = heldBy
  }

  // MARK: refusals

  /// Nothing was sent, and the same call would be refused again until a person changes the setting.
  static func noAutomation(_ t: Target) -> ScreenError {
    ScreenError(.noGrant, "macOS has not allowed Clara Screen to control \(t.name), \(nothingSentToIt). A person allows it in System Settings, under Privacy & Security, Automation",
                retryable: false, extra: ["reason": "no_automation", "grant": "automation", "app": t.name])
  }
  /// Nothing was sent: the person has the question in front of them and has not answered it.
  static func unanswered(_ t: Target) -> ScreenError {
    ScreenError(.timeout, "macOS is asking the person whether Clara Screen may control \(t.name), and they have not answered yet. Nothing was sent to it: send the same call again once they have",
                retryable: true, extra: ["reason": "automation_unanswered", "grant": "automation", "app": t.name])
  }
  /// Nothing was sent: macOS did not say whether the helper may.
  static func unknownPermission(_ t: Target, _ code: Int) -> ScreenError {
    ScreenError(.failed, "macOS did not say whether Clara Screen may control \(t.name) (error \(code)), so nothing was sent to it", retryable: true,
                extra: ["reason": "automation_unknown", "grant": "automation", "app": t.name])
  }
  static func notRunning(_ t: Target) -> ScreenError {
    ScreenError(.failed, "\(t.name) is not running any more, \(nothingSentToIt)", retryable: true, extra: ["reason": "browser_not_running", "app": t.name])
  }
  /// What a refusal says of a call that sent the browser nothing. A refusal that comes after a window of the
  /// caller's was asked to take the page says what went in its place (`afterGone`), so every refusal that can
  /// come then says it in these words.
  static let nothingSent = "Nothing was sent"
  /// The same, as the refusals say it of a browser that macOS keeps the helper from or that has quit.
  static let nothingSentToIt = "so nothing was sent to it"
  /// A refusal that says nothing was sent, when a window of the caller's had been asked to take the page before
  /// it and the browser no longer had it (`reuse`). That request went out, so the sentence would not be true of
  /// the call: the refusal says what went, and that no page was opened. Any other refusal is as it was.
  static func afterGone(_ e: ScreenError, _ t: Target, windows: [UInt32]) -> ScreenError {
    guard !windows.isEmpty else { return e }
    let asked = "asked to take the page in window \(windows.map(String.init).joined(separator: ", ")) of this caller's, which it no longer has"
    let said: String
    if e.detail.contains(nothingSent) {
      said = e.detail.replacingOccurrences(of: nothingSent, with: "\(t.name) was \(asked), and nothing else was sent. No page was opened")
    } else if e.detail.contains(nothingSentToIt) {
      said = e.detail.replacingOccurrences(of: nothingSentToIt, with: "so nothing more was sent to it after it was \(asked). No page was opened")
    } else {
      return e
    }
    return ScreenError(e.code, said, retryable: e.retryable, extra: e.extra)
  }
  /// Nothing was sent. `everyApp`: the person is in another app, and the browser would come in front of it.
  /// `untold`: macOS named no app as the one in front, so nothing says that the person is not in the browser.
  static func userActive(_ t: Target, everyApp: Bool = false, untold: Bool = false) -> ScreenError {
    let why = everyApp
      ? "The user is using the Mac, and \(t.name) comes in front of every app for a moment when it makes a window"
      : untold
        ? "The user is using the Mac, and the app in front could not be told, so a new window in \(t.name) may come up in front of theirs"
        : "The user is using \(t.name), and a new window would come up in front of theirs"
    return ScreenError(.userActive, "\(why). \(nothingSent): try again after \(Int(LeaseTable.userIdleInterval)) seconds without user input",
                       retryable: true, extra: ["app": t.name])
  }
  /// Nothing was sent: an agent holds the foreground, and the browser would come in front of what it is doing
  /// there. `own`: the agent that asked is the one that holds it, so the same call is refused again while it does.
  /// `forward`: the call asked for the browser to come forward. `inFront`: the browser is the app in front, so a
  /// new window comes up in front of the one that has the keyboard. `untold`: macOS named no app as the one in
  /// front, so nothing says that it is not the browser: the same call may go through in a moment, under the
  /// caller's own hold too. The holder's name is data from its client.
  static func foregroundHeld(_ t: Target, by holder: Agent, own: Bool, forward: Bool, inFront: Bool = false, untold: Bool = false) -> ScreenError {
    let who = own ? "This caller holds the foreground" : "\"\(holder.shownName)\" holds the foreground"
    let free = "try again once the foreground is released"
    let why: String
    if forward {
      why = ", so \(t.name) is not brought forward. \(nothingSent): \(free)"
    } else if inFront {
      why = " and \(t.name) is the app in front, so a new window would come up in front of the window that has the keyboard. \(nothingSent): "
        + (own ? "open the page with activate to have the new window in front on purpose, or \(free)" : free)
    } else if untold {
      why = " and the app in front could not be told, so a new window in \(t.name) may come up in front of the window that has the keyboard. \(nothingSent): "
        + (own ? "open the page with activate to have the new window in front on purpose, or try again in a moment" : "try again in a moment")
    } else {
      why = ", and \(t.name) comes in front of every app for a moment when it makes a window, which would take the keyboard there. \(nothingSent): "
        + (own ? "open the page with activate to bring \(t.name) forward on purpose, or \(free)" : free)
    }
    return ScreenError(.notLeased, who + why, retryable: !own || (untold && !forward && !inFront),
                       extra: ["reason": "foreground_held", "app": t.name, "held_by": Agent.shown(holder.id), "held_by_name": holder.shownName])
  }
  /// A stop or a locked screen came after a window was made for the agent and before its page was sent: the
  /// refusal is the stop's own, and says what is there.
  static func haltedBeforePage(_ t: Target, window: UInt32, _ stop: ScreenError) -> ScreenError {
    var extra = stop.extra
    extra["window"] = Int(window)
    extra["app"] = t.name
    extra["page_sent"] = false
    let said = stop.detail.isEmpty ? stop.code.rawValue : stop.detail
    return ScreenError(stop.code, "\(said). \(t.name) had made window \(window) for this caller by then, and the page was not sent into it: the window is this caller's and shows no page",
                       retryable: stop.retryable, extra: extra)
  }
  static func settling(_ t: Target) -> ScreenError {
    ScreenError(.failed, "\(t.name) is still opening or closing windows, so the one a page opens in could not be told from them. \(nothingSent): try again in a moment",
                retryable: true, extra: ["reason": "browser_settling", "app": t.name])
  }
  /// No window was asked for: a question that comes before it got no answer.
  static func unresponsive(_ t: Target, _ f: ScriptFailure) -> ScreenError {
    ScreenError(.timeout, "\(t.name) did not answer a question about its windows (\(Self.said(f))). No window was asked for: try again in a moment",
                retryable: true, extra: ["reason": "browser_unresponsive", "app": t.name])
  }
  /// No window was asked for: a question that comes before it got an answer this helper does not read.
  static func unreadable(_ t: Target, _ f: ScriptFailure) -> ScreenError {
    ScreenError(.failed, "\(t.name) answered a question about its windows in a form Clara Screen does not read (\(Self.said(f))). No window was asked for", retryable: false,
                extra: ["reason": "browser_unreadable", "app": t.name])
  }
  static func cap(_ r: Request, has: [UInt32]) -> ScreenError {
    let list = has.map(String.init).joined(separator: ", ")
    return ScreenError(.failed, "this caller has \(r.cap) window\(r.cap == 1 ? "" : "s") of its own open already\(list.isEmpty ? "" : " (\(list))"), which is as many as it may have. \(nothingSent): close one of them first",
                       retryable: false, extra: ["reason": "window_cap", "windows": has.map { Int($0) }, "count": r.cap])
  }
  /// The browser answered a request for a window with an error, and no new window is listed.
  static func refused(_ t: Target, _ f: ScriptFailure) -> ScreenError {
    ScreenError(.failed, "\(t.name) refused the request (\(Self.said(f))), and it shows no new window: nothing was opened", retryable: false,
                extra: ["reason": "browser_refused", "app": t.name])
  }
  /// A request went out and the window it made, if it made one, cannot be told from the browser's others.
  static func unconfirmed(_ t: Target, _ why: String, new: Int) -> ScreenError {
    let asked = t.family == .safari ? "the page" : "a window for the page"
    return ScreenError(.failed, "\(t.name) was asked for \(asked), and the window could not be told for certain: \(why). It is not recorded as this caller's and will not be closed for it. Do not open the page again: list the windows of \(t.name), and leave what is there to the person",
                       retryable: false, extra: ["reason": "open_url_unconfirmed", "app": t.name, "count": new])
  }
  /// A window of the agent's own was asked to take the page and did not: the browser refused, or the request never
  /// reached it.
  static func refusedInOwn(_ t: Target, window: UInt32, _ f: ScriptFailure) -> ScreenError {
    ScreenError(.failed, "\(t.name) did not take the page in window \(window), which is this caller's (\(Self.said(f))). The window is as it was", retryable: false,
                extra: ["reason": "browser_refused", "window": Int(window), "app": t.name])
  }
  /// A window of the agent's own was asked to take the page, and the answer did not come.
  static func unknownInOwn(_ t: Target, window: UInt32, _ f: ScriptFailure) -> ScreenError {
    ScreenError(.failed, "\(t.name) was asked to take the page in window \(window), which is this caller's, and did not say whether it did (\(Self.said(f))). Read the window before asking again",
                retryable: false, extra: ["reason": "delivery_unknown", "window": Int(window), "app": t.name])
  }
  /// No existing browser window was available to open a new tab in. Nothing was sent.
  static func noTabWindow(_ t: Target, window: UInt32?) -> ScreenError {
    let what = window.map { "\(t.name) has no open window \($0) for a new tab" }
      ?? "\(t.name) has no open window for a new tab"
    let next = window == nil ? "open a URL without newTab to create a window, or open \(t.name) first" : "list the windows of \(t.name) and pass an open window id"
    return ScreenError(.noWindow, "\(what). \(nothingSent): \(next)", retryable: false,
                       extra: ["reason": "no_target_window", "app": t.name])
  }
  /// The browser refused creating a tab in `window`.
  static func refusedTab(_ t: Target, window: UInt32, _ f: ScriptFailure) -> ScreenError {
    ScreenError(.failed, "\(t.name) refused to open a new tab in window \(window) (\(Self.said(f))). The window is as it was", retryable: false,
                extra: ["reason": "browser_refused", "window": Int(window), "app": t.name])
  }
  /// A request for a new tab in `window` went out and got no clear reply.
  static func unknownTab(_ t: Target, window: UInt32, _ f: ScriptFailure) -> ScreenError {
    ScreenError(.failed, "\(t.name) was asked for a new tab in window \(window) and did not say whether it opened (\(Self.said(f))). Read the window before asking again",
                retryable: false, extra: ["reason": "delivery_unknown", "window": Int(window), "app": t.name])
  }
  /// A new tab was requested in `window`, but the selected tab could not be verified.
  static func unconfirmedTab(_ t: Target, window: UInt32) -> ScreenError {
    ScreenError(.failed, "\(t.name) was asked for a new tab in window \(window), and the selected tab could not be confirmed. Read the window before opening another tab",
                retryable: false, extra: ["reason": "new_tab_unconfirmed", "window": Int(window), "app": t.name])
  }

  private static func said(_ f: ScriptFailure) -> String {
    switch f {
    case .denied: return "macOS did not allow it"
    case .gone: return "it is not running"
    case .refused(let code, let message): return message.isEmpty ? "error \(code)" : "error \(code): \(Agent.shown(message, limit: 120))"
    case .unknown(let code): return code == BrowserOpener.timedOut ? "no answer in time" : "error \(code)"
    case .unreadable(let what): return Agent.shown(what, limit: 120)
    }
  }
  /// The Apple Event Manager's code for a request that got no reply in time.
  public static let timedOut = -1712
  /// Its code for an object the browser does not have: a window that has gone.
  public static let noSuchObject = -1728

  // MARK: open

  /// Opens `url` for an agent in a browser that is running. Throws a `ScreenError` that says what was and was not
  /// sent. The caller has checked the address, the stop and the lock, and that the app is not hidden.
  ///
  /// `halted` answers with the refusal when screen control was stopped or the screen locked, and nil otherwise. It
  /// is asked once the open has its turn, and before each request that is sent for the agent: the wait for a
  /// person to answer macOS, for another open, or for the browser may have been long. Putting the person's own
  /// window back in front (`restore`) is not held by it: that undoes what the open did, for the person.
  ///
  /// `watchFront` is called right before the browser is asked for a window, when it is not to come forward: making
  /// one may bring it in front of the person's app.
  ///
  /// `foreground` answers with the agent that holds the foreground lease, and nil when nobody does. It is asked
  /// first of all, before macOS is asked for its permission (`heldBack`), and then where the person is asked
  /// about: once the open has its turn, right before the browser is asked for a window, and once more after the
  /// watch was announced (`underHold`).
  public func open(_ r: Request, in t: Target, halted: () -> ScreenError? = { nil }, watchFront: () -> Void = {},
                   foreground: () -> Agent? = { nil }) throws -> Opened {
    // The windows of the agent's that were asked to take the page and that the browser no longer had. What
    // refuses the open after one of them says so, where it would have said that nothing was sent.
    var gone: [UInt32] = []
    do { return try opening(r, in: t, halted: halted, watchFront: watchFront, foreground: foreground, gone: &gone) }
    catch let e as ScreenError { throw Self.afterGone(e, t, windows: gone) }
  }

  private func opening(_ r: Request, in t: Target, halted: () -> ScreenError?, watchFront: () -> Void,
                       foreground: () -> Agent?, gone: inout [UInt32]) throws -> Opened {
    // An agent that holds the foreground is asked about before anybody else is. The permission that comes next
    // can put macOS's own question to the person, in front of what that agent is doing, for a page the hold
    // refuses in any case.
    if let held = heldBack(r, in: t, foreground: foreground) { throw held }
    switch scripting.permission(pid: t.pid, wait: consentWait) {
    case .allowed: break
    case .denied: throw Self.noAutomation(t)
    case .unanswered: throw Self.unanswered(t)
    case .gone: throw Self.notRunning(t)
    case .unknown(let code): throw Self.unknownPermission(t, code)
    }
    // One open at a time in a process: the windows are counted before and after, and two counts would mix.
    let turn = lock.withLock { () -> NSLock in
      if let l = busy[t.pid] { return l }
      let l = NSLock(); busy[t.pid] = l; return l
    }
    turn.lock(); defer { turn.unlock() }
    // A person who was asked by macOS took their time, and so may the open ahead of this one have.
    if let stop = halted() { throw stop }
    // A browser that is to come forward is asked for nothing while another agent has the foreground.
    if let held = underHold(r, t, foreground, window: false) { throw held }
    if r.newTab { return try openNewTab(r, in: t, halted: halted, foreground: foreground) }
    if r.reuse, let own = try reuse(r, in: t, halted: halted, foreground: foreground, gone: &gone) { return own }
    // A page that goes into a window the agent has brings nothing up, so only a new window is held back.
    if let person = inTheWay(r, t) { throw person }
    if let held = underHold(r, t, foreground, window: true) { throw held }
    // A window that has gone holds no place. One a person closed a moment ago may still be in the ledger, which is
    // cleared of such windows on a timer: counted, it would refuse this window for one that is not there.
    forgetGone(of: r.agent, in: t)
    guard ledger.reserve(agent: r.agent, cap: r.cap) else {
      throw Self.cap(r, has: ledger.windows(of: r.agent).map(\.window))
    }
    let made: Made
    do { made = try make(r, in: t, halted: halted, watchFront: watchFront, foreground: foreground) } catch { ledger.release(agent: r.agent); throw error }
    // The window is the agent's from here on, whatever becomes of the page.
    ledger.record(made.own)
    var failure: ScreenError?
    if t.family == .chromium {
      // The window was looked for in between: a stop that came meanwhile leaves it without the page.
      if let stop = halted() {
        failure = Self.haltedBeforePage(t, window: made.own.window, stop)
      } else {
        do { try scripting.navigate(pid: t.pid, family: .chromium, window: made.own.scripting, url: r.url) } catch let f as ScriptFailure {
          // Refused, or never delivered: the window is there without the page. No answer: it may have taken it.
          switch f {
          case .refused, .denied, .gone: failure = Self.refusedInOwn(t, window: made.own.window, f)
          case .unknown, .unreadable: failure = Self.unknownInOwn(t, window: made.own.window, f)
          }
        }
      }
    }
    // Under a hold nothing watches for a browser that comes forward, so what `restore` sees of it is said.
    let after = r.activate ? (restored: Bool?.none, cameForward: false) : restore(made, in: t, held: foreground() != nil)
    if let failure { throw failure }
    return Opened(window: made.own.window, reused: false, frontRestored: after.restored, cameForward: after.cameForward)
  }

  /// The refusal a page would get now because an agent holds the foreground, or nil: what `open` says of a hold
  /// before it has asked for anything, as a question of its own. Nothing is asked of the browser, of macOS or of
  /// a person, and nothing is changed: a window that has gone stays in the ledger until an open forgets it.
  /// `open` asks this first of all. Whoever is about to ask a person to approve a page asks it before they do, so
  /// that nobody is asked about a page the hold refuses. A hold that begins later is met where `open` asks again,
  /// and so is a window of the agent's that the browser turns out not to have any more.
  ///
  /// `running`: false for a browser that is not running. It has no window to take the page and is not the app in
  /// front, and nothing is read of a process then.
  public func heldBack(_ r: Request, in t: Target, running: Bool = true, foreground: () -> Agent?) -> ScreenError? {
    guard let holder = foreground() else { return nil }
    // A browser that is to come forward is asked for nothing while another agent has the foreground.
    if r.activate { return underHold(r, t, { holder }, window: false) }
    // A new tab goes into an existing window and spawns no new window, so it does not come forward without activate.
    if r.newTab { return nil }
    guard running else { return underHold(r, t, { holder }, window: true, look: .another) }
    // A page that goes into a window the agent has brings nothing up, so only a new window is held back.
    if r.reuse {
      let (listed, inUse) = looked(r, in: t)
      if ledger.windows(of: r.agent).contains(where: { $0.pid == t.pid && listed.contains($0.window) && usable($0, by: r, inUse: inUse) }) { return nil }
    }
    return underHold(r, t, { holder }, window: true)
  }

  /// Where the browser is among the apps. `untold`: macOS named no app as the one in front.
  enum Front { case browser, another, untold }

  /// Read anew by whoever asks: the person or the agent that holds the foreground may have brought the browser
  /// forward since the last look.
  private func front(of t: Target) -> Front {
    guard let pid = desk.frontPid() else { return .untold }
    return pid == t.pid ? .browser : .another
  }

  /// The refusal of a new window while the person is in its way, or nil. A window that comes up in the person's
  /// own browser while they type there takes their keyboard for a moment. By its source the Chromium family comes
  /// in front of every app when it makes a window, so there the person is in the way whatever app they are in.
  /// `look`: where the browser is, when whoever asks has just read it. An app in front that cannot be told is not
  /// a browser that is behind: the person may be in it, so a new window waits.
  private func inTheWay(_ r: Request, _ t: Target, look: Front? = nil) -> ScreenError? {
    guard !r.activate, desk.userActive() else { return nil }
    let front = look ?? self.front(of: t)
    if front == .browser { return Self.userActive(t) }
    if t.family == .chromium { return Self.userActive(t, everyApp: true) }
    return front == .untold ? Self.userActive(t, untold: true) : nil
  }

  /// The refusal of a browser that would come in front of an agent that holds the foreground, or nil. That agent
  /// works in front, and its input goes to whatever has the keyboard: a browser that comes forward takes the rest
  /// of what it types. Nothing would hand the front back either, since the focus watch stands down while the
  /// foreground is held. So without `activate` a hold counts as the person does (`inTheWay`): the Chromium family
  /// is asked for no window (`window`) under any hold, and either family is asked for none while it is the app in
  /// front, where a new window comes up in front of the one that has the keyboard. The caller's own hold counts
  /// too: that caller asks for the front on purpose, with `activate`. With `activate` nothing is asked of a
  /// browser while another agent holds the foreground: a window that is made comes forward, and a window that is
  /// put in front is laid over every app.
  ///
  /// `look`: where the browser is, when whoever asks has just read it. Otherwise it is read here, each time a
  /// hold is asked about and a new window depends on it. An app in front that cannot be told is not a browser
  /// that is behind: nothing says that the window would not come up in front of the one that has the keyboard, so
  /// it is asked for no more than in a browser that is in front.
  private func underHold(_ r: Request, _ t: Target, _ foreground: () -> Agent?, window: Bool, look: Front? = nil) -> ScreenError? {
    guard let holder = foreground() else { return nil }
    let own = holder.id == r.agent
    if r.activate { return own ? nil : Self.foregroundHeld(t, by: holder, own: false, forward: true) }
    guard window else { return nil }
    let front = look ?? self.front(of: t)
    if front == .another, t.family != .chromium { return nil }
    return Self.foregroundHeld(t, by: holder, own: own, forward: false, inFront: front == .browser, untold: front == .untold && t.family != .chromium)
  }

  /// What `reuse` goes by: the windows the process has, and the one of them the person is using, if they are.
  private func looked(_ r: Request, in t: Target) -> (listed: Set<UInt32>, inUse: UInt32?) {
    let windows = desk.windows(pid: t.pid)
    // The window is in the person's own browser, and they can land in it: the Dock shows them the browser's front
    // window whoever opened it. While they are using the browser, its front window is theirs to finish in. They
    // may be using it too when the app in front cannot be told.
    let inUse = !r.activate && desk.userActive() && front(of: t) != .another ? windows.first(where: \.onscreen)?.id : nil
    return (Set(windows.map(\.id)), inUse)
  }

  /// Whether a page may go into a window of the agent's that the process still has: not into one another agent
  /// works in, or the person is using.
  private func usable(_ own: OwnedWindow, by r: Request, inUse: UInt32?) -> Bool {
    if let holder = heldBy(own.window), holder != r.agent { return false }
    return own.window != inUse
  }

  /// Forgets the agent's windows in this process that the window server no longer has. Its windows in another
  /// browser are not this process's to answer for: whoever keeps the ledger clears those (`WindowLedger.prune`).
  private func forgetGone(of agent: String, in t: Target) {
    let listed = Set(desk.windows(pid: t.pid).map(\.id))
    for own in ledger.windows(of: agent) where own.pid == t.pid && !listed.contains(own.window) { ledger.forget(own.window) }
  }

  /// The agent's newest window in this process that it can still use, sent to the page. Nil: it has none, and a new one is opened.
  /// `gone` takes each window the browser was asked to send to the page and no longer had.
  private func reuse(_ r: Request, in t: Target, halted: () -> ScreenError?, foreground: () -> Agent?, gone: inout [UInt32]) throws -> Opened? {
    let (listed, inUse) = looked(r, in: t)
    for own in ledger.windows(of: r.agent).reversed() where own.pid == t.pid {
      // One that has gone is forgotten; one another agent works in, or the person is using, is left to them.
      guard listed.contains(own.window) else { ledger.forget(own.window); continue }
      guard usable(own, by: r, inUse: inUse) else { continue }
      if let stop = halted() { throw stop }
      if let held = underHold(r, t, foreground, window: false) { throw held }
      do {
        try scripting.navigate(pid: t.pid, family: t.family, window: own.scripting, url: r.url)
        // A browser that is to come forward shows the page it was asked for, not the window it happened to have in front.
        if r.activate {
          // Navigation may outlast the hold. A page already went out, so the ordinary
          // pre-delivery refusal would incorrectly invite a second navigation.
          if let stop = halted() ?? underHold(r, t, foreground, window: false) {
            var extra = stop.extra
            extra["window"] = Int(own.window)
            extra["app"] = t.name
            extra["page_sent"] = true
            let said = extra["reason"] as? String == "foreground_held"
              ? "Another agent took the foreground" : (stop.detail.isEmpty ? stop.code.rawValue : stop.detail)
            throw ScreenError(stop.code, "\(said). The page was sent to window \(own.window) before the interruption. The window was not raised. Check it before opening the page again",
                              retryable: false, extra: extra)
          }
          try? scripting.bringToFront(pid: t.pid, window: own.scripting)
        }
        return Opened(window: own.window, reused: true)
      } catch let f as ScriptFailure {
        switch f {
        case .denied: throw Self.noAutomation(t)
        case .gone: throw Self.notRunning(t)
        // The browser no longer has it by that id: closed a moment ago. The next one, or a new one. The request
        // went out all the same, and what refuses the open from here on says so.
        case .refused(let code, _) where code == Self.noSuchObject: ledger.forget(own.window); gone.append(own.window)
        case .refused: throw Self.refusedInOwn(t, window: own.window, f)
        case .unknown, .unreadable: throw Self.unknownInOwn(t, window: own.window, f)
        }
      }
    }
    return nil
  }

  /// Opens `r.url` in a new tab of an existing window (either `r.window`, the caller's newest usable own window,
  /// or the browser's frontmost usable onscreen window), selects it, and verifies the selected tab.
  private func openNewTab(_ r: Request, in t: Target, halted: () -> ScreenError?, foreground: () -> Agent?) throws -> Opened {
    let all = desk.windows(pid: t.pid)
    let real = all.filter(\.real)
    let inUse = !r.activate && desk.userActive() && front(of: t) != .another ? all.first(where: \.onscreen)?.id : nil
    let targetDesk: DeskWindow
    var scriptingID: ScriptingID?

    if let wanted = r.window {
      guard let found = real.first(where: { $0.id == wanted }) else { throw Self.noTabWindow(t, window: wanted) }
      if let holder = heldBy(found.id), holder != r.agent {
        throw ScreenError(.notLeased, "window \(found.id) is held by another caller. \(Self.nothingSent)", retryable: true,
                          extra: ["reason": "other_client", "window": Int(found.id), "app": t.name])
      }
      if found.id == inUse { throw Self.userActive(t) }
      targetDesk = found
      scriptingID = ledger.all.first(where: { $0.window == found.id && $0.pid == t.pid })?.scripting
    } else {
      let listed = Set(real.map(\.id))
      var picked: (DeskWindow, ScriptingID?)?
      for own in ledger.windows(of: r.agent).reversed() where own.pid == t.pid {
        guard listed.contains(own.window) else { ledger.forget(own.window); continue }
        guard usable(own, by: r, inUse: inUse), let dw = real.first(where: { $0.id == own.window }) else { continue }
        picked = (dw, own.scripting)
        break
      }
      if let picked {
        targetDesk = picked.0
        scriptingID = picked.1
      } else {
        let candidates = real.filter { $0.onscreen } + real.filter { !$0.onscreen }
        guard !candidates.isEmpty else { throw Self.noTabWindow(t, window: nil) }
        var found: DeskWindow?
        var blockedByUser = false
        for dw in candidates {
          if let holder = heldBy(dw.id), holder != r.agent { continue }
          if dw.id == inUse { blockedByUser = true; continue }
          found = dw
          break
        }
        if let found {
          targetDesk = found
          scriptingID = ledger.all.first(where: { $0.window == found.id && $0.pid == t.pid })?.scripting
        } else if blockedByUser {
          throw Self.userActive(t)
        } else {
          throw ScreenError(.notLeased, "every open window of \(t.name) is held by another caller. \(Self.nothingSent)", retryable: true,
                            extra: ["reason": "other_client", "app": t.name])
        }
      }
    }

    let resolvedID: ScriptingID
    if let scriptingID {
      resolvedID = scriptingID
    } else {
      switch t.family {
      case .safari:
        resolvedID = .number(Int32(truncatingIfNeeded: targetDesk.id))
      case .chromium:
        let ids: [ScriptingID]
        do { ids = try scripting.windowIDs(pid: t.pid) } catch let f as ScriptFailure {
          switch f {
          case .denied: throw Self.noAutomation(t)
          case .gone: throw Self.notRunning(t)
          case .unknown: throw Self.unresponsive(t, f)
          case .unreadable: throw Self.unreadable(t, f)
          case .refused: throw Self.noTabWindow(t, window: targetDesk.id)
          }
        }
        var matches: [ScriptingID] = []
        for sid in ids {
          if let b = try? scripting.bounds(pid: t.pid, window: sid), Self.same(b, targetDesk.frame) {
            matches.append(sid)
          }
        }
        guard matches.count == 1 else {
          throw ScreenError(.failed, "\(t.name) window \(targetDesk.id) could not be uniquely matched to a scripting window (\(matches.count) matches). \(Self.nothingSent)",
                            retryable: false, extra: ["reason": "window_unmatched", "window": Int(targetDesk.id), "app": t.name])
        }
        resolvedID = matches[0]
      }
    }

    if let stop = halted() { throw stop }
    if let held = underHold(r, t, foreground, window: false) { throw held }
    let beforeTab = try? scripting.selectedTab(pid: t.pid, family: t.family, window: resolvedID)
    let created: TabInfo?
    do {
      created = try scripting.makeTab(pid: t.pid, family: t.family, window: resolvedID, url: r.url)
    } catch let f as ScriptFailure {
      switch f {
      case .denied: throw Self.noAutomation(t)
      case .gone: throw Self.notRunning(t)
      case .refused: throw Self.refusedTab(t, window: targetDesk.id, f)
      case .unknown, .unreadable: throw Self.unknownTab(t, window: targetDesk.id, f)
      }
    }

    let verified = verifySelectedTab(pid: t.pid, family: t.family, window: resolvedID, requestedURL: r.url, before: beforeTab, created: created)
    guard let verified else { throw Self.unconfirmedTab(t, window: targetDesk.id) }

    if r.activate {
      if let stop = halted() ?? underHold(r, t, foreground, window: false) {
        var extra = stop.extra
        extra["window"] = Int(targetDesk.id)
        extra["app"] = t.name
        extra["page_sent"] = true
        let said = extra["reason"] as? String == "foreground_held"
          ? "Another agent took the foreground" : (stop.detail.isEmpty ? stop.code.rawValue : stop.detail)
        throw ScreenError(stop.code, "\(said). The new tab was opened in window \(targetDesk.id) before the interruption. The window was not raised. Check it before opening the page again",
                          retryable: false, extra: extra)
      }
      try? scripting.bringToFront(pid: t.pid, window: resolvedID)
    }
    return Opened(window: targetDesk.id, reused: true, newTab: true, tab: verified)
  }

  private func verifySelectedTab(pid: Int32, family: BrowserFamily, window: ScriptingID, requestedURL: String,
                                 before: TabInfo?, created: TabInfo?) -> TabInfo? {
    let deadline = desk.now().addingTimeInterval(restoreWait)
    let wantHost = URL(string: requestedURL)?.host?.lowercased()
    func urlMatches(_ actual: String?) -> Bool {
      guard let actual, !actual.isEmpty else { return false }
      if actual.lowercased().hasPrefix(requestedURL.lowercased()) { return true }
      if let wantHost, let gotHost = URL(string: actual)?.host?.lowercased(), gotHost == wantHost || gotHost.hasSuffix("." + wantHost) { return true }
      return false
    }
    while true {
      if let current = try? scripting.selectedTab(pid: pid, family: family, window: window), current.selected {
        let indexMatched = created.map { current.index == $0.index } ?? false
        let grew = before?.count.map { (current.count ?? 0) > $0 && (current.count == nil || current.index == current.count) } ?? false
        let urlMatched = urlMatches(current.url)
        if indexMatched || grew || urlMatched {
          return TabInfo(index: current.index, count: current.count ?? created?.count, url: current.url ?? created?.url,
                         title: current.title ?? created?.title, selected: true)
        }
      }
      if desk.now() >= deadline { return nil }
      desk.pause(poll)
    }
  }

  /// Everything the window server has for a process once two looks in a row show the same windows of its own
  /// (`real`), or nil when they never did within `settleWait`. What it keeps beside them may come and go.
  private func settled(pid: Int32) -> [DeskWindow]? {
    let deadline = desk.now().addingTimeInterval(settleWait)
    var last = desk.windows(pid: pid)
    while true {
      desk.pause(poll)
      let now = desk.windows(pid: pid)
      if Set(now.filter(\.real).map(\.id)) == Set(last.filter(\.real).map(\.id)) { return now }
      if desk.now() >= deadline { return nil }
      last = now
    }
  }

  /// The windows of its own that the process did not have before, on any desktop, looked for until there is one and
  /// two looks in a row agree, or `wait` is over. What it keeps beside its windows is not counted: none of it is a
  /// window a person opened, and none can hold the page.
  private func fresh(pid: Int32, before: Set<UInt32>, wait: TimeInterval) -> [DeskWindow] {
    let deadline = desk.now().addingTimeInterval(wait)
    var last: [DeskWindow]?
    while true {
      let new = desk.windows(pid: pid).filter { $0.real && !before.contains($0.id) }
      if !new.isEmpty, let last, last.map(\.id) == new.map(\.id), last.map(\.frame) == new.map(\.frame) { return new }
      if desk.now() >= deadline { return new }
      last = new
      desk.pause(poll)
    }
  }

  /// A window that was made and told from the others, and what was in front before it.
  private struct Made {
    let own: OwnedWindow
    /// The browser's front window before, by the window server, and by the browser's own id where it is known.
    let front: UInt32?
    let frontID: ScriptingID?
    /// Where the browser was among the apps at the last look before it was asked for the window.
    let look: Front
  }

  private func make(_ r: Request, in t: Target, halted: () -> ScreenError?, watchFront: () -> Void, foreground: () -> Agent?) throws -> Made {
    guard let before = settled(pid: t.pid) else { throw Self.settling(t) }
    // The browser's windows were waited for, and it is asked about its front window next.
    if let stop = halted() { throw stop }
    let known = Set(before.map(\.id))
    let front = before.first(where: \.onscreen)
    // Whether the browser is the app in front as it is asked about its front window. What is put back afterwards
    // goes by a later look, the last before the request for a window.
    let early = desk.frontPid() == t.pid
    // The browser's own id of its front window is what that window is put back by, and that is asked for only in
    // a browser that is the app in front (`restore`): any other is not asked which window it has in front.
    var frontID: ScriptingID?
    if !r.activate, let front {
      switch t.family {
      // The Safari family names a window by its number, so it is asked nothing for it.
      case .safari: frontID = ScriptingID.number(Int32(truncatingIfNeeded: front.id))
      // The Chromium family names it by an id of its own. The id of the window it calls its first is kept only when
      // that window is where the window server has the front one: no other window is ever put in front.
      case .chromium where !early: break
      case .chromium:
        do {
          if let id = try scripting.frontWindow(pid: t.pid) {
            let said = try scripting.bounds(pid: t.pid, window: id)
            if Self.same(said, front.frame) { frontID = id }
          }
        } catch let f as ScriptFailure {
          switch f {
          case .denied: throw Self.noAutomation(t)
          case .gone: throw Self.notRunning(t)
          case .refused: frontID = nil   // it has no window it will name: nothing is put back through it
          case .unknown: throw Self.unresponsive(t, f)
          case .unreadable: throw Self.unreadable(t, f)
          }
        }
      }
    }
    // The last moment nothing has gone out: a browser that was slow to answer about its front window is not asked
    // for a window once a person has stopped it, or has come back to the Mac, or an agent has taken the foreground.
    // The app in front is read for it here, once for the person and the hold both, and the last such look is
    // what is gone by afterwards (`restore`): the browser may have come in front, or gone behind, since its
    // windows were waited for.
    if let stop = halted() { throw stop }
    var look = self.front(of: t)
    if let person = inTheWay(r, t, look: look) { throw person }
    if let held = underHold(r, t, foreground, window: true, look: look) { throw held }
    // A browser may come in front of the person's app as it makes the window: watched from here, not from when
    // the call began.
    if !r.activate {
      watchFront()
      // Starting the watch can wait for an earlier handback. Recheck before creating a window.
      if let stop = halted() { throw stop }
      look = self.front(of: t)
      if let person = inTheWay(r, t, look: look) { throw person }
      if let held = underHold(r, t, foreground, window: true, look: look) { throw held }
    }
    // From here a request for a window goes out. Whatever comes back, the window list decides what is said.
    var made: ScriptingID?    // Chromium: the id the browser gave the window it made
    var named: ScriptingID?   // Safari: the window it has in front straight after
    var failure: ScriptFailure?
    var sent = false
    do {
      switch t.family {
      case .safari:
        try scripting.makeDocument(pid: t.pid, url: r.url)
        sent = true
        // Asked at once, before anything else can come up in front of it.
        named = try scripting.frontWindow(pid: t.pid)
      case .chromium:
        made = try scripting.makeWindow(pid: t.pid)
        sent = true
      }
    } catch let f as ScriptFailure {
      // Not delivered, and nothing was delivered before it: nothing was sent at all.
      if f.undelivered, !sent { throw f == .denied ? Self.noAutomation(t) : Self.notRunning(t) }
      failure = f
    }
    let new = fresh(pid: t.pid, before: known, wait: failure == nil ? appearWait : appearWait / 2)
    if let failure {
      if new.isEmpty, !sent, case .refused = failure { throw Self.refused(t, failure) }
      throw Self.unconfirmed(t, new.isEmpty ? "it did not answer as expected (\(Self.said(failure))), and no new window is listed yet" : "it did not answer as expected (\(Self.said(failure)))", new: new.count)
    }
    guard !new.isEmpty else { throw Self.unconfirmed(t, "it answered, and no new window is listed", new: 0) }
    let window: DeskWindow, scriptingID: ScriptingID
    switch t.family {
    case .safari:
      guard case .number(let n)? = named else { throw Self.unconfirmed(t, "it named no front window after it was asked", new: new.count) }
      guard new.count == 1 else { throw Self.unconfirmed(t, "\(new.count) windows are new, and the one it made cannot be told from the rest", new: new.count) }
      guard Int64(new[0].id) == Int64(n) else { throw Self.unconfirmed(t, "the window it has in front is not the one that is new", new: new.count) }
      window = new[0]; scriptingID = .number(n)
    case .chromium:
      guard let made else { throw Self.unconfirmed(t, "it gave no id for the window it made", new: new.count) }
      guard let said = try? scripting.bounds(pid: t.pid, window: made) else {
        throw Self.unconfirmed(t, "it did not say where the window it made is", new: new.count)
      }
      let there = new.filter { Self.same($0.frame, said) }
      guard there.count == 1 else {
        throw Self.unconfirmed(t, "\(there.count) of the \(new.count) new windows are where it says the one it made is", new: new.count)
      }
      window = there[0]; scriptingID = made
    }
    let own = OwnedWindow(window: window.id, agent: r.agent, pid: t.pid, bundle: t.bundle, scripting: scriptingID, opened: desk.now())
    return Made(own: own, front: front?.id, frontID: frontID, look: look)
  }

  /// Puts the window that was the browser's front one back in front of the new one, in a browser that is the app
  /// in front, and says how the browser lies once the new window is there. What it answers is read from the
  /// window list and from the app in front, not taken on the browser's word.
  ///
  /// `restored`: nil when there was no window to put back; false when the window that was in front is not in
  /// front again. `cameForward`: an agent holds the foreground (`held`), and the browser is the app in front now
  /// though another app was at the last look before it was asked for the window, with the new window its front
  /// one (`Opened.cameForward`).
  private func restore(_ m: Made, in t: Target, held: Bool) -> (restored: Bool?, cameForward: Bool) {
    let showing = desk.windows(pid: t.pid).filter(\.onscreen).map(\.id)
    let inFront = desk.frontPid() == t.pid
    // A browser that was behind another app and is the app in front now, with the new window first: it came
    // forward as it made the window, or the person or the agent that holds the foreground brought it forward in
    // that moment. The window behind the new one had the keyboard only in the second case, and nothing says which
    // it was. So nothing is moved. Under a hold nothing else says that the browser came forward, so it is said
    // here. A front that could not be told at that look says nothing of where the browser was.
    let came = held && inFront && m.look == .another && showing.first == m.own.window
    guard let front = m.front, front != m.own.window else { return (nil, came) }
    // The new window came up behind it, or on another desktop: it is in front as it was, and nothing is moved.
    if showing.first == front { return (true, false) }
    // A window is put in front through the system's own ordering, which by a note in the Chromium source lays it
    // over the windows of every app, whether or not its own app is the one in front. For a person in another app
    // that is their own browser window on top of what they are working in. So the order is put back only in a
    // browser that was the app in front when the window was asked for and still is. Any other keeps the new
    // window in front of its others, and the reply says so.
    //
    // And only the window that lies directly behind the new one is put back. That is where the window that was
    // in front is when nothing but the new window has moved. With another window between them, or in front of
    // the new one, somebody has changed the order since the windows were read: what they put there stays.
    guard m.look == .browser, inFront, showing.first == m.own.window, showing.dropFirst().first == front else { return (false, came) }
    if let id = m.frontID { try? scripting.bringToFront(pid: t.pid, window: id) }
    // It had the keyboard in that window too.
    desk.raise(pid: t.pid, window: front)
    let deadline = desk.now().addingTimeInterval(restoreWait)
    while true {
      if desk.windows(pid: t.pid).first(where: \.onscreen)?.id == front { return (true, false) }
      if desk.now() >= deadline { return (false, false) }
      desk.pause(poll)
    }
  }

  /// Whether a frame from the window server and bounds from the browser are one rectangle, to the point.
  static func same(_ a: CGRect, _ b: CGRect) -> Bool {
    abs(a.minX - b.minX) <= 1 && abs(a.minY - b.minY) <= 1 && abs(a.width - b.width) <= 1 && abs(a.height - b.height) <= 1
  }
}
