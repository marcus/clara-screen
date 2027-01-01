// The running helper: op handlers over the socket, and the watchers that push events.
import AppKit
import ScreenCore
import ScreenNotes

final class Helper {
  let leases = LeaseTable()
  let streams = WindowStreams()
  let refs = RefTable<El>()
  let overlay = Overlay()
  let tap = InputTap()
  let notes = Notes(host: .helper)
  lazy var platform = MacPlatform(overlay: overlay)
  lazy var runner = Runner(platform: platform, leases: leases, refs: refs)
  /// The windows agents opened themselves (open_url). In memory: a helper that restarts has forgotten them.
  let ledger = WindowLedger()
  lazy var opener = BrowserOpener(scripting: MacBrowserScripting(), desk: MacBrowserDesk(leases: leases), ledger: ledger) { [leases] w in
    leases.lease(forWindow: w)?.agent.id
  }
  var server: Server!
  /// What changed in each window under a lease that a caller asked about, in memory only (ScreenCore/ChangeLog.swift).
  /// Nothing is logged and no app is observed until a `changes` request is answered. A helper that restarts begins
  /// every number anew, with other random bits in them.
  let changes = ChangeLog(firstSeq: ChangeLog.firstSeq(startedAt: Date(), run: Int.random(in: 0..<(1 << ChangeLog.runBits))))
  lazy var axWatch = AXWatch(changes: changes)
  lazy var changeWatch = ChangeWatch(log: changes, source: axWatch, own: selfPid)
  let grantWatch = GrantWatch { (AXIsProcessTrusted(), CGPreflightScreenCaptureAccess()) }
  /// Stopped survives a restart (KeepAlive, doctor, install): only re-arming clears it.
  private let stoppedFlag = supportDir + "/stopped"
  private var announced: [UInt32: Int] = [:]   // last generation broadcast per leased window
  private var tracked: [String: CGRect] = [:]   // lease id -> last outline frame
  private let trackLock = NSLock()
  private struct Cached {
    let text: String; let refs: Int; let truncated: Bool; let omitted: Int; let clipped: Int; let offscreen: Int; let element: JSON?
    let appleMenu: String?; let pageURL: String?; let at: Date
  }
  private var axCache: [String: Cached] = [:]
  private let cacheLock = NSLock()

  func start() throws {
    if FileManager.default.fileExists(atPath: stoppedFlag) { _ = leases.stop(); overlay.stopped(true) }
    let fd = try Server.makeSocket(at: socketPath)
    server = Server { [unowned self] req, conn in try handle(req, client: conn.id) }
    server.onClose = { [unowned self] conn in clientGone(conn.id) }
    AXUIElementSetMessagingTimeout(AXUIElementCreateSystemWide(), 2)
    _ = changeWatch   // made here, on one thread, before any request can ask for it
    // Told to the connections the log names, and to no other: each asked for this window's changes itself.
    changes.onDirty = { [unowned self] clients, window, seq in
      server.send(["event": "window_dirty", "window": Int(window), "seq": seq], to: clients)
    }
    Session.shared.onChange = { [unowned self] locked in
      if locked {
        streams.stopAll(ScreenError(.locked, "the screen is locked or asleep"))
        // Nothing is heard of any app while the screen is locked. A log begins anew with the next `changes` request.
        changeWatch.unwatchAll(ScreenError(.locked, "the screen is locked or asleep"))
      }
      server.broadcast(["event": locked ? "locked" : "unlocked"])
      // A menu that an act opened is closed at the lock where its app answers, and asked again at the unlock.
      runner.menusScreenLocked(locked)
    }
    Session.shared.start()
    Displays.watchVisibleFrames()
    server.serve(fd: fd)
    overlay.onStopAgent = { [unowned self] name in stopAgent(name) }
    overlay.onRearm = { [unowned self] in arm() }
    tap.foregroundHeld = { [unowned self] in leases.foregroundLease != nil }
    tap.onStopKey = { [unowned self] in stop(reason: "stop_key") }
    tap.anyLease = { [unowned self] in !leases.isEmpty }
    tap.onSwitchInput = { [unowned self] at, click in leases.noteSwitchInput(now: at, click: click) }
    tap.onSwitchPlaced = { [unowned self] at, pid in leases.placeSwitchInput(at: at, pid: pid) }
    tap.onOpenInput = { [unowned self] at in leases.noteOpenInput(now: at) }
    tap.onActivity = { [unowned self] at in leases.noteUserActivity(now: at) }
    tap.onOwnControls = { [unowned self] p in overlay.promptContains(p) }
    // The person's click, key or scroll closes a menu that an act opened, and a move of the pointer has the record
    // looked at again. This runs where the tap does: it only notes what came, and the close or the look goes from
    // a worker (OpenedMenus).
    tap.onInput = { [unowned self] kind in
      if kind == "move" { runner.menusPersonMoved() } else { runner.menusPersonActed(kind: kind) }
    }
    tap.onPointer = { [unowned self] kind, p in if kind == "click" { notes.clicked(at: p) } else { notes.scrolled(at: p) } }
    noteSettings = NotificationCenter.default.addObserver(forName: UserDefaults.didChangeNotification, object: UserDefaults.standard,
                                                          queue: nil) { [unowned self] _ in notes.preferencesChanged() }
    runner.trace = { log($0) }
    _ = opener   // made here, on one thread, before any request can ask for it
    // The watch an act leaves behind names the app that took focus. It is judged by that act's rules.
    runner.spawn = { work in DispatchQueue.global(qos: .userInitiated).async(execute: hiddenApps.carrying(work)) }
    runner.onLateFocus = { [unowned self] e in
      log("late focus: \(e["app"] ?? "?") came forward \(e["after_ms"] ?? "?") ms after an action by \(e["name"] ?? "?"); restored=\(e["restored"] ?? false)")
      server.broadcast(e)
    }
    tap.onUser = { [unowned self] window, pid, kind in
      if leases.noteUserInput(window: window, now: Date(), kind: kind) {
        // A pointer move counts as the person's input while an agent holds the foreground. Then it closes the menus
        // that acts opened, as any other input of the person's does.
        if kind == "move" { runner.menusPersonActed(kind: kind) }
        let affected = leases.all.filter { $0.foreground || $0.window == window }
        for id in Set(affected.map(\.agent.id)) { overlay.hide(agent: id, linger: false) }
        var e: JSON = ["event": "user_input", "kind": kind]
        e["window"] = window.map { Int($0) } ?? NSNull(); e["pid"] = pid.map { Int($0) } ?? NSNull()
        server.broadcast(e)
      }
    }
    watchGrants()
    let timer = DispatchSource.makeTimerSource(queue: DispatchQueue(label: "clara-screen.watch"))
    timer.schedule(deadline: .now() + 0.5, repeating: 0.5)
    var ticks = 0
    timer.setEventHandler { [unowned self] in
      ticks += 1
      watchLeases()
      if ticks % 4 == 0 { forgetClosed() }
      if ticks % 6 == 0 { DispatchQueue.main.async { self.watchGrants() } }
      if ticks % 120 == 0 { prune() }
      if ticks % 1200 == 0 { Capture.sweep() }
    }
    timer.resume()
    keep = timer
    let grants = grantWatch.read()
    log("clara-screen \(reportedVersion) listening on \(socketPath); ax=\(grants.ax) screen=\(grants.screen) skylight=\(slPostToPid != nil) windowLocation=\(setWindowLocation != nil)")
  }
  private var keep: Any?, noteSettings: Any?

  // MARK: ops

  /// A request is judged by the app rules it states and by the built-in list, never by what another request said.
  func handle(_ r: Request, client: String? = nil) throws -> JSON { try hiddenApps.judging(r) { try answer(r, client: client) } }

  private func answer(_ r: Request, client: String?) throws -> JSON {
    // ax and look use ax_tree and capture on the wire. Lease renewals use
    // lease_set. A window number alone does not identify the calling agent.
    switch r.op {
    case "ax", "ax_tree", "look", "capture", "read_text", "window_frame", "window_info", "windows",
         "lease_set", "lease_renew", "stream_start", "stream_frame", "pointer_step", "act", "clipboard", "open_url":
      if let id = Agent.parse(r.raw["agent"])?.id {
        overlay.touch(agent: id)
      } else if let lease = r.string("lease"), let owner = leases.all.first(where: { $0.id == lease }) {
        overlay.touch(agent: owner.agent.id)
      }
    default: break
    }
    switch r.op {
    case "hello": return hello()
    case "setup":
      DispatchQueue.main.async { (NSApp.delegate as? SetupController)?.show() }
      return ["opening": true]
    case "setup_status": return SetupDiagnostics.report(watch: grantWatch)
    case "windows":
      if Session.shared.locked { throw ScreenError(.locked, "the screen is locked or asleep") }
      let list = Windows.list(displays: Displays.current(), systemChrome: try r.systemChrome(), app: r.string("app"),
                              ownerBundle: WindowFilter.normalize(r.string("owner_bundle")), onScreenOnly: try r.flag("on_screen_only", default: false),
                              opened: { [ledger] w, pid in ledger.mark(of: w, pid: pid) },
                              leased: { [leases] w in leases.holder(ofWindow: w) })
      return ["windows": list]
    case "window_info": return try windowInfo(r)
    case "keys_reach":
      // What keys sent to the window from behind would be told, asked before a click that is sent for them.
      guard AXIsProcessTrusted() else { throw ScreenError(.noGrant, "Accessibility is not granted") }
      return try runner.keysReach(window: try r.require(r.windowID("window"), "window"), systemChrome: try r.systemChrome())
    case "capture": return try capture(r)
    case "read_text": return try readText(r)
    case "stream_start": return try streams.start(r, leases: leases)
    case "stream_frame": return try streams.frame(r, leases: leases)
    case "stream_stop": streams.stop(try r.streamID()); return ["stopped": true]
    case "ax_tree": return try axTree(r)
    case "changes": return try changesSince(r, client: client)
    case "watch_launch":
      let token = try r.require(r.string("launch"), "launch")
      if let bundle = r.string("bundle") {
        let agent = try r.require(Agent.parse(r.raw["agent"]), "agent")
        runner.watchLaunch(bundle: bundle, token: token, agent: agent)
      } else {
        runner.checkLaunch(token: token, cancel: try r.flag("cancel", default: false))
      }
      return [:]
    case "watch_front":
      let token = try r.require(r.string("watch"), "watch")
      // Armed for the process that owns the act's window. A client that names a bundle and no window, as an older
      // one does, is given no watch: any process of that bundle would count, the person's own browser included.
      if let window = r.windowID("window") {
        let agent = try r.require(Agent.parse(r.raw["agent"]), "agent")
        runner.watchFront(window: window, token: token, agent: agent, client: client)
        return [:]
      }
      if r.string("bundle") != nil { return [:] }
      // The act is still running, by its client's word.
      if try r.flag("renew", default: false) { runner.renewFront(token: token); return [:] }
      return runner.readFront(token: token, byAct: try r.flag("by_act", default: false))
    case "describe":
      guard AXIsProcessTrusted() else { throw ScreenError(.noGrant, "Accessibility is not granted") }
      // Reuse act parsing without transporting typed content or requiring scroll deltas.
      var fields = r.raw
      if r.string("act") == "type" || r.string("act") == "set_value" { fields["text"] = "" }
      if r.string("act") == "scroll" { fields["dy"] = 1 }
      let action = try ActRequest.parse(Request(fields))
      let pid = try r.require(r.int("expected_pid"), "expected_pid")
      let bundle = try r.require(r.string("expected_bundle"), "expected_bundle")
      return try runner.describe(action, expectedPid: pid, expectedBundle: bundle)
    case "act":
      let a = try ActRequest.parse(r)
      invalidate(a.window)
      defer { invalidate(a.window); if a.op == .scroll || a.action.flatMap(Semantic.parse) == .scrollTo { notes.scrolled(window: a.window) } }
      return try Clipboard().trackingChanges { try runner.act(a) }
    case "clipboard":
      guard leases.armed else { throw ScreenError(.stopped, "screen control is stopped") }
      guard !Session.shared.locked else { throw ScreenError(.locked, "the screen is locked or asleep") }
      return try Clipboard().handle(r) { act in
        invalidate(act.window)
        defer { invalidate(act.window) }
        let reply = try runner.act(act)
        if reply["blocked_by"] != nil { throw ScreenError(.failed, "Copy intercepted") }
      }
    case "pointer_step":
      let window = try r.require(r.windowID("window"), "window")
      defer { if (r.int("scroll_dy") ?? 0) != 0 { notes.scrolled(window: window) } }
      return try runner.pointerStep(lease: r.string("lease"), window: window,
                                    x: try r.require(r.double("x"), "numeric x"), y: try r.require(r.double("y"), "numeric y"),
                                    left: try r.flag("left", default: false), right: try r.flag("right", default: false),
                                    scrollDY: r.raw["scroll_dy"] == nil ? 0 : try r.require(r.int("scroll_dy"), "integer scroll_dy"),
                                    scrollUnit: try r.string("scroll_unit").map { u in
                                      guard let v = ScrollUnit(rawValue: u) else { throw ScreenError(.badRequest, "scroll_unit is line or pixel") }
                                      return v
                                    } ?? .line)
    case "pointer_release":
      let id = try r.require(r.string("lease"), "lease")
      let held = runner.releasePointer(forLease: id)
      return ["released": held != nil, "left": held?.left ?? false, "right": held?.right ?? false]
    case "menu_release": return runner.releaseMenus(forLease: try r.require(r.string("lease"), "lease"))
    case "lease_set": return try leaseSet(r, client: client)
    case "lease_clear":
      let id = try r.require(r.string("lease"), "lease")
      if let l = leases.clear(id) { return dropped([l]).json }
      return [:]
    case "cursor": return try cursor(r)
    case "note": return try note(r)
    case "window_frame":
      guard AXIsProcessTrusted() else { throw ScreenError(.noGrant, "Accessibility is not granted") }
      let id = try r.require(r.windowID("window"), "window")
      defer { invalidate(id) }
      return try runner.windowFrame(r, displays: Displays.current(offMain: true), cocoaVisibleFrames: Displays.visibleFrames()) { w, change in
        let found = AX.windowRead(pid: w.pid, id: w.id)
        guard let el = found.element else { throw ScreenError.noAxWindow(w, for: .frame, answered: found.answered) }
        let attr: String, value: AXValue?
        switch change {
        case .position(var point): attr = kAXPositionAttribute; value = AXValueCreate(.cgPoint, &point)
        case .size(var size): attr = kAXSizeAttribute; value = AXValueCreate(.cgSize, &size)
        }
        guard let value else { throw ScreenError(.failed, "cannot encode \(attr)") }
        let result = AXUIElementSetAttributeValue(el, attr as CFString, value)
        guard result == .success else { throw ScreenError(.failed, "\(w.app) refused \(attr) (AXError \(result.rawValue))", retryable: false) }
      }
    case "window_manage": return try windowManage(r)
    case "browser_info": return try browserInfo(r)
    case "open_url": return try openURL(r)
    case "open_url_guard": return try openURLGuard(r)
    case "launch_guard": return try launchGuard(r)
    case "stop": stop(reason: "request"); return ["armed": false]
    case "arm": arm(); return ["armed": true]
    default: throw ScreenError(.badRequest, "unknown op \"\(r.op)\"")
    }
  }

  /// Answers from state held behind locks, never from the main thread: a main thread stalled in a slow hit test must
  /// not push hello past the client's connect timeout. Displays come from the window server alone.
  func hello() -> JSON {
    let grants = grantWatch.read()
    let build = HelperBuild.current
    return ["helper_version": build.version, "build_version": build.build, "update_channel": build.updateChannel,
            "protocol": protocolVersion, "pid": Int(getpid()),
            "bundle": Bundle.main.bundleIdentifier ?? "", "grants": ["ax": grants.ax, "screen": grants.screen],
            "displays": Displays.current(offMain: true).displays.map(\.json), "armed": leases.armed, "locked": Session.shared.locked,
            "capabilities": ["skylight_post": slPostToPid != nil, "window_location": setWindowLocation != nil,
                             // `keys_reach` is answered: whether keys sent to a window from behind would reach it.
                             "keys_reach": true,
                             "ax_window_id": AX.available, "event_tap": tap.running, "window_info": true, "window_frame": true, "clipboard": true, "pointer_step": true, "foreground_restore": true,
                             "set_value_keys": true, "watch_launch": true, "watch_front": true, "watch_front_window": true, "read_text": true, "ax_full_text": true, "ax_excerpt": true, "ax_offscreen": true, "ax_loading": true, "ax_web_scope": true, "ax_max_ms": true,
                             "ax_menubar_dialog": true, "open_url": true, "open_url_tab": true, "ax_within": true, "changes": true,
                             // The change log logs nothing an app posts while its keyboard is in a password field or
                             // cannot be read (ChangeLog.keyboard). A helper that says `changes` without this word
                             // can log what a page says of its root for each key typed into a password field, so a
                             // client asks for changes only of a helper that says both.
                             "changes_quiet": true,
                             // `launch_guard` is answered: core asks it before it starts an app that is not to come forward.
                             "launch_guard": true,
                             // `open_url_guard` is answered: core asks it before it asks a person to approve a page.
                             "open_url_guard": true,
                             // An act request's `paste: false` is read: such an act never puts text on the pasteboard.
                             "act_no_paste": true,
                             "consent_reach": true,
                             // The helper closes a menu of the menu bar that an act opened, and `menu_release` asks it to.
                             "menu_release": true,
                             // An act request's `borrow_focus` is read: a click may send its control's key behind other apps.
                             "borrow_focus": true,
                             // `note` is answered: subtitles and marks for the person (ScreenNotes).
                             "notes": true]]
  }

  /// One window as `windows` lists it, without listing the rest: a caller that knows the number (before a look, a
  /// lease, an act) needs no walk of every app. `front` comes from on-screen windows alone.
  func windowInfo(_ r: Request) throws -> JSON {
    if Session.shared.locked { throw ScreenError(.locked, "the screen is locked or asleep") }
    let wid = try r.require(r.windowID("window"), "window")
    guard let w = Windows.info(wid, systemChrome: try r.systemChrome()) else { throw ScreenError(.noWindow, "window \(wid) is gone") }
    if hiddenApps.contains(w.bundle) { throw ScreenError(.hiddenApp, "\(w.app) is hidden from agents") }
    // Only an on-screen app window can be the one in front.
    let front = w.onscreen && !w.systemChrome && Windows.isFront(wid)
    return ["window": w.listing(display: Displays.current().display(for: w.frame)?.id, front: front,
                                heldBy: leases.holder(ofWindow: wid),
                                panelFor: w.bundle == Stacking.openSavePanelBundle
                                  ? Stacking.panelHost(serviceName: Windows.app(w.pid)?.localizedName) : nil,
                                openedBy: w.systemChrome ? nil : ledger.mark(of: wid, pid: w.pid))]
  }

  // MARK: a page in a browser window of the agent's own

  /// A browser that is not one of the two families is refused before anything is sent to it or asked of anyone.
  static func unsupportedBrowser(_ bundle: String) -> ScreenError {
    ScreenError(.failed, "a page can be opened in \(BrowserFamily.named). \(Agent.shown(bundle, limit: 80)) is none of them, so nothing was sent to it",
                retryable: false, extra: ["reason": "browser_unsupported"])
  }

  /// Whether a browser is one a page can be opened in, and whether it runs: what core asks before it asks anyone
  /// for approval. Nothing is sent to the browser.
  func browserInfo(_ r: Request) throws -> JSON {
    let bundle = try r.require(r.string("bundle"), "bundle")
    guard let family = BrowserFamily.of(bundle: bundle) else { throw Self.unsupportedBrowser(bundle) }
    if hiddenApps.contains(bundle) { throw ScreenError(.hiddenApp, "\(Agent.shown(bundle, limit: 80)) is hidden from agents") }
    var reply: JSON = ["bundle": bundle, "family": family.rawValue, "running": false]
    if let app = Browsers.running(bundle: bundle) {
      reply["running"] = true
      reply["pid"] = Int(app.processIdentifier)
      reply["launched"] = app.isFinishedLaunching
    }
    return reply
  }

  /// Asked by core before it asks a person to approve a page: the refusal the page would get now because an
  /// agent holds the foreground (BrowserOpener.heldBack), or nothing. A person's yes is not kept from one call to
  /// the next, so a page that is refused for the hold after they were asked would have them asked again at each
  /// retry. Nothing is sent to the browser, macOS is asked nothing, and nothing is recorded. `app` is the name
  /// the refusal says for a browser that is not running, as the caller gave it. Whether such a browser may be
  /// started is not answered here: core asks `launch_guard` for that, before the person too.
  func openURLGuard(_ r: Request) throws -> JSON {
    let agent = try r.require(Agent.parse(r.raw["agent"]), "agent")
    let bundle = try r.require(r.string("bundle"), "bundle")
    let reuse = try r.flag("reuse", default: true), activate = try r.flag("activate", default: false)
    let newTab = try r.flag("new_tab", default: false)
    let targetWindow: UInt32? = r.raw["window"] == nil ? nil : try r.require(r.windowID("window"), "window")
    if newTab && !reuse { throw ScreenError(.badRequest, "new_tab opens in an existing window and cannot be combined with reuse: false") }
    if targetWindow != nil && !newTab { throw ScreenError(.badRequest, "window goes with new_tab: true") }
    guard let family = BrowserFamily.of(bundle: bundle) else { throw Self.unsupportedBrowser(bundle) }
    if hiddenApps.contains(bundle) { throw ScreenError(.hiddenApp, "\(Agent.shown(bundle, limit: 80)) is hidden from agents") }
    let app = Browsers.running(bundle: bundle)
    let named = Agent.shown(r.string("app") ?? "", limit: 80)
    let name = app?.localizedName ?? (named.isEmpty ? Agent.shown(bundle, limit: 80) : named)
    // A browser that is not running has no process to read: `heldBack` is told so, and reads none.
    let target = BrowserOpener.Target(pid: app?.processIdentifier ?? 0, bundle: bundle, name: name, family: family)
    // The address is not read for this question.
    let asked = BrowserOpener.Request(agent: agent.id, url: "", reuse: reuse, activate: activate, newTab: newTab, window: targetWindow)
    if let held = opener.heldBack(asked, in: target, running: app != nil, foreground: { [self] in leases.foregroundLease?.agent }) { throw held }
    return [:]
  }

  /// Asked by core right before it starts an app for an agent that is not to come forward: the refusal of a start
  /// that may not go ahead now (LaunchGuard), or nothing. Core starts apps itself, through Launch Services, so
  /// nothing is started here and nothing is sent to the app. `page`: the app is a browser that is started to show
  /// a page, so what holds the window back that it is asked for next holds the start back as well. `app` is the
  /// name the refusal says, as the caller gave it.
  func launchGuard(_ r: Request) throws -> JSON {
    let agent = try r.require(Agent.parse(r.raw["agent"]), "agent")
    let bundle = try r.require(r.string("bundle"), "bundle")
    let page = try r.flag("page", default: false)
    if hiddenApps.contains(bundle) { throw ScreenError(.hiddenApp, "\(Agent.shown(bundle, limit: 80)) is hidden from agents") }
    let named = Agent.shown(r.string("app") ?? "", limit: 80)
    // For a page the process is the one a page is opened in, as `browser_info` told core of it.
    let running = page ? Browsers.running(bundle: bundle) != nil
                       : NSRunningApplication.runningApplications(withBundleIdentifier: bundle).contains { !$0.isTerminated }
    // The foreground lease is asked about as the launch watch asks (Runner.watchLaunch): while the table has
    // one, that watch is not armed, and nothing would see the app come forward.
    if let refusal = LaunchGuard.refusal(app: named.isEmpty ? Agent.shown(bundle, limit: 80) : named, agent: agent.id, running: running,
                                         page: page, family: page ? BrowserFamily.of(bundle: bundle) : nil,
                                         holder: leases.foregroundLease?.agent, userActive: MacBrowserDesk(leases: leases).userActive()) {
      throw refusal
    }
    return [:]
  }

  /// Opens a web address for an agent in a window of its own (BrowserOpener), or sends a window it has to the
  /// address, and records a new window as the agent's. Core has judged the address against the policy; the helper's
  /// own floor is that nothing but an http or https address is ever handed to a browser. The reply is the window as
  /// a listing gives it, with what a caller needs to know before it reads it: whether it is covered, and whether
  /// the browser's front window is as it was. The log holds the window and the app, never the address.
  func openURL(_ r: Request) throws -> JSON {
    let began = Date()
    guard leases.armed else { throw ScreenError(.stopped, "screen control is stopped") }
    guard !Session.shared.locked else { throw ScreenError(.locked, "the screen is locked or asleep", retryable: true, extra: ["reason": "locked"]) }
    let agent = try r.require(Agent.parse(r.raw["agent"]), "agent")
    let bundle = try r.require(r.string("bundle"), "bundle")
    let url = try r.require(r.string("url"), "url")
    let lower = url.lowercased()
    let rest = lower.hasPrefix("https://") ? lower.dropFirst(8) : lower.hasPrefix("http://") ? lower.dropFirst(7) : Substring()
    guard let first = rest.unicodeScalars.first, first != "/", first != "?", first != "#", url.utf8.count <= 4096,
          !url.unicodeScalars.contains(where: { $0.value <= 0x20 || $0.value == 0x7f }) else {
      throw ScreenError(.badRequest, "url must be an http or https address with a host, without spaces, of 4096 bytes at most", retryable: false,
                        extra: ["reason": "url_scheme_refused"])
    }
    let cap = try r.raw["cap"] == nil ? WindowLedger.defaultCap : r.require(r.int("cap"), "integer cap")
    guard (1...64).contains(cap) else { throw ScreenError(.badRequest, "cap is a number of windows from 1 to 64") }
    let reuse = try r.flag("reuse", default: true), activate = try r.flag("activate", default: false)
    let newTab = try r.flag("new_tab", default: false)
    let targetWindow: UInt32? = r.raw["window"] == nil ? nil : try r.require(r.windowID("window"), "window")
    if newTab && !reuse { throw ScreenError(.badRequest, "new_tab opens in an existing window and cannot be combined with reuse: false") }
    if targetWindow != nil && !newTab { throw ScreenError(.badRequest, "window goes with new_tab: true") }
    guard let family = BrowserFamily.of(bundle: bundle) else { throw Self.unsupportedBrowser(bundle) }
    if hiddenApps.contains(bundle) { throw ScreenError(.hiddenApp, "\(Agent.shown(bundle, limit: 80)) is hidden from agents") }
    guard let app = Browsers.running(bundle: bundle) else {
      throw ScreenError(.failed, "\(Agent.shown(bundle, limit: 80)) is not running, so nothing was sent to it", retryable: true, extra: ["reason": "browser_not_running"])
    }
    let name = app.localizedName ?? bundle
    guard app.isFinishedLaunching else {
      throw ScreenError(.failed, "\(name) is still starting, so nothing was sent to it: try again in a moment", retryable: true,
                        extra: ["reason": "browser_settling", "app": name])
    }
    let target = BrowserOpener.Target(pid: app.processIdentifier, bundle: bundle, name: name, family: family)
    // A window an agent opened that has gone holds no place under its cap, in this browser or another. The timer
    // forgets such windows every two seconds: an open that comes sooner is not refused for one that is not there.
    forgetClosed()
    // The focus watch of this open runs under the token the client watches by, so that what it sees reaches the
    // caller, and is armed anew right before the browser is asked for a window: the watch a launch gets began with
    // the call, and is over by the time a browser that was started, is slow or was busy makes its window. A client
    // that sent no token is watched all the same: the front goes back to the person's app whoever asked.
    let launch = r.string("launch") ?? UUID().uuidString
    // What the watch has seen by the time the open ends, refused or not, is said before the reply goes out.
    defer { if !activate { runner.checkLaunch(token: launch, cancel: false) } }
    let opened = try opener.open(BrowserOpener.Request(agent: agent.id, url: url, cap: cap, reuse: reuse, activate: activate, newTab: newTab, window: targetWindow), in: target,
                                 halted: { [self] in pageHalt(agent: agent, since: began) },
                                 watchFront: { [self] in runner.rewatchLaunch(bundle: bundle, token: launch, agent: agent) },
                                 // The lease the focus watch stands down for: under it nothing would see the browser come forward.
                                 foreground: { [self] in leases.foregroundLease?.agent })
    invalidate(opened.window)
    // The title is the page's once it has one. A moment is given for it; the caller reads the page next in any case.
    var info = Windows.info(opened.window)
    for _ in 0..<10 where info?.title.isEmpty == true {
      Thread.sleep(forTimeInterval: 0.1)
      info = Windows.info(opened.window)
    }
    guard let w = info else {
      ledger.forget(opened.window)
      throw ScreenError(.noWindow, "window \(opened.window) of \(name) took the page and has closed since", retryable: false, extra: ["window": Int(opened.window), "app": name])
    }
    let front = w.onscreen && Windows.isFront(w.id)
    let ownMark = ledger.owner(of: w.id, pid: w.pid).map(WindowLedger.mark) ?? (opened.newTab ? nil : WindowLedger.mark(of: agent.id))
    var reply: JSON = ["window": w.listing(display: Displays.current().display(for: w.frame)?.id, front: front,
                                           heldBy: leases.holder(ofWindow: w.id), openedBy: ownMark),
                       "reused": opened.reused, "family": family.rawValue]
    if opened.newTab {
      reply["new_tab"] = true
      if let tab = opened.tab {
        var tj: JSON = ["index": tab.index, "selected": tab.selected]
        if let count = tab.count { tj["count"] = count }
        if let tabURL = AXTree.sanitizePageURL(tab.url) { tj["url"] = tabURL }
        if let title = tab.title, !title.isEmpty { tj["title"] = title }
        reply["tab"] = tj
      }
    }
    if let restored = opened.frontRestored { reply["front_restored"] = restored }
    // The browser is the app in front now and was not when it was asked for the window: it came forward.
    if opened.cameForward { reply["came_forward"] = true }
    let covers = w.onscreen ? Windows.occludedBy(w.id, region: w.frame) : []
    if !covers.isEmpty { reply["occluded"] = true; reply["occludedBy"] = covers.map(Int.init) }
    log("open_url: \(agent.name) \(opened.newTab ? "opened a new tab in window" : opened.reused ? "sent a page to its window" : "opened window") \(w.id) in \(name)\(covers.isEmpty ? "" : ", covered")")
    return reply
  }

  /// Why an open that is under way sends nothing more, or nil: everything is stopped or was since the open began,
  /// its agent was stopped since then, or the screen is locked. The open waits for a person to answer macOS, for
  /// the open ahead of it and for the browser, so what held on entry is asked again before each request it sends.
  private func pageHalt(agent: Agent, since began: Date) -> ScreenError? {
    if let stop = leases.stopSince(began, agent: agent.id, shown: agent.shownName) { return stop }
    if Session.shared.locked { return ScreenError(.locked, "the screen is locked or asleep", retryable: true, extra: ["reason": "locked"]) }
    return nil
  }

  /// Forgets the windows of the ledger that are gone: one a person closed, or whose browser quit.
  private func forgetClosed() {
    guard !ledger.all.isEmpty else { return }
    for gone in ledger.prune(alive: { Windows.info($0.window)?.pid == $0.pid }) { refs.forget(gone.window); invalidate(gone.window) }
  }

  func capture(_ r: Request) throws -> JSON {
    if Session.shared.locked { throw ScreenError(.locked, "the screen is locked or asleep") }
    let target = try r.require(r.object("target"), "target")
    // Sized against the target once its shape is known (Shot.resolveEdge): a thin strip may exceed the usual cap.
    let edge = r.int("edge")
    let rect: CGRect?
    if r.raw["rect"] != nil {
      guard let parsed = parseRect(r.raw["rect"]), parsed.width > 0, parsed.height > 0 else {
        throw ScreenError(.badRequest, "rect must be {x, y, width, height} with positive width and height")
      }
      rect = parsed
    } else {
      rect = nil
    }
    let quality = min(1, max(0.3, r.double("quality") ?? 0.75))
    let t0 = Date()
    let shot = try Capture.shot(target, edge: edge, rect: rect, displays: Displays.current(), systemChrome: try r.systemChrome())
    let covers = shot.window.map { Windows.occludedBy($0, region: shot.frame) } ?? []
    // A picture taken after an act says so (`after`). Where the helper chooses the file, it is named as one, and
    // the pictures of that kind are held to a ceiling (Capture.holdAfterPictures). A look says nothing, and is not.
    let after = r.bool("after") == true && r.string("out") == nil
    // Only JPEGs under the home folder or a temporary one, at the path `out` names once made standard (Shot.outPath).
    guard let out = ScreenCore.Shot.outPath(r.string("out") ?? Capture.ownPath(after: after),
                                            home: NSHomeDirectory(), temp: NSTemporaryDirectory()) else {
      throw ScreenError(.badRequest, "out must be an absolute .jpg path under \(NSHomeDirectory()), /tmp or the temporary folder, and not on an external volume")
    }
    var image = shot.image
    var ax: AXTree.Result?
    if r.bool("annotate") == true, let wid = shot.window, AXIsProcessTrusted(),
       let w = Windows.info(wid), let root = AX.root(window: w) {
      // Set-of-Marks: the same refs an ax_tree read gives, drawn where their elements are. Without AX the plain shot stands.
      // The marks of a page need the page in the tree, so its app is asked for it as before an ax_tree read. The
      // picture is taken already, and marks read seconds after it could lie beside what it shows: nothing is waited
      // for here, and the marks of a page that had to be asked for come with the next shot.
      AX.askForWebContent(w, awaitPage: false)
      _ = refs.observe(wid, size: w.frame.size)
      // Each ref records the role and label drawn, for the live identity check before an act.
      let source = RecordingSource(LiveAX(focused: AX.focusedElement(pid: w.pid)))
      let res = AXTree.render(root: El(e: root), source: source, clip: w.frame, maxBytes: AXTree.byteBudget(r.int("max_bytes")), maxDepth: 40,
                              options: AXTree.Options(inline: true)) { self.refs.ref(for: $0, window: wid, info: source.last($0)) }
      if res.webAreas > 0 { AX.sawPage(in: w) }
      let targets = res.marks.filter { $0.frame.intersects(shot.frame) }
        .map { (ref: $0.ref, rect: Marks.toPixels($0.frame, frame: shot.frame, scale: shot.scale)) }
      if let marked = Capture.annotate(image, targets: targets, pixelsPerPoint: CGFloat(shot.scale)) { image = marked }
      ax = res
    }
    let bytes = try Capture.writeJPEG(image, quality: quality, to: out)
    var reply: JSON = ["path": out, "size": ["width": shot.image.width, "height": shot.image.height], "scale": shot.scale,
                       "frame": rectJSON(shot.frame), "bytes": bytes, "ms": Int(Date().timeIntervalSince(t0) * 1000)]
    if let w = shot.window {
      reply["window"] = Int(w)
      if !covers.isEmpty { reply["occluded"] = true; reply["occludedBy"] = covers.map(Int.init) }
      // Use the full window size. Observing a crop would invalidate the refs just drawn on it.
      reply["generation"] = refs.observe(w, size: (shot.windowFrame ?? shot.frame).size).generation
      if let wf = shot.windowFrame { reply["window_frame"] = rectJSON(wf) }
    }
    if let d = shot.display { reply["display"] = Int(d) }
    if let fit = shot.fit { reply["fit"] = fit }
    if let cropped = shot.rect { reply["rect"] = rectJSON(cropped) }
    // Whether the requested edge was cut down (or raised) to the one used, so a caller never mistakes a capped
    // shot for the size it asked for.
    reply["edge"] = shot.edge; reply["clamped"] = shot.clamped
    if shot.clamped, let edge { reply["requested_edge"] = edge }
    if let ax { reply["ax"] = ax.text; reply["refs"] = ax.refs; reply["truncated"] = ax.truncated }
    if after { Capture.holdAfterPictures() }
    return reply
  }

  /// The text drawn in a window, or in `rect` of it (window points from its top left), recognized on this Mac from
  /// a capture that stays in memory: for what accessibility cannot see, such as a grid drawn on a canvas. Lines come
  /// in reading order as `[text, x, y, width, height, confidence]` with the box in window points, so the middle of
  /// one is a point to click. The capture is the one `capture` takes, with its refusals, at the window's own pixels
  /// up to `Shot.maxEdge`. `languages` names what to expect besides Latin and Cyrillic; a name the recognizer does
  /// not know is refused before anything is captured. Nothing is written, and the log does not hold the text.
  func readText(_ r: Request) throws -> JSON {
    if Session.shared.locked { throw ScreenError(.locked, "the screen is locked or asleep") }
    let wid = try r.require(r.windowID("window"), "window")
    var rect: CGRect?
    if r.raw["rect"] != nil {
      guard let parsed = parseRect(r.raw["rect"]), parsed.width > 0, parsed.height > 0 else {
        throw ScreenError(.badRequest, "rect must be {x, y, width, height} with positive width and height")
      }
      rect = parsed
    }
    var languages: [String] = []
    if r.raw["languages"] != nil {
      guard let asked = r.strings("languages"), !asked.isEmpty, asked.count <= 8 else {
        throw ScreenError(.badRequest, "languages is a list of one to eight language names such as ja-JP")
      }
      languages = try TextReader.expected(asked)
    }
    let t0 = Date()
    let shot = try Capture.shot(["window": Int(wid)], edge: ScreenCore.Shot.maxEdge, rect: rect, displays: Displays.current(), systemChrome: try r.systemChrome())
    let covers = Windows.occludedBy(wid, region: shot.frame)
    let window = shot.windowFrame ?? shot.frame
    let region = shot.rect ?? CGRect(origin: .zero, size: window.size)
    var reply: JSON = ["window": Int(wid), "rect": rectJSON(region), "scale": shot.scale, "lines": try TextReader.read(shot.image, region: region, languages: languages),
                       "generation": refs.observe(wid, size: window.size).generation, "ms": Int(Date().timeIntervalSince(t0) * 1000)]
    if !covers.isEmpty { reply["occluded"] = true; reply["occludedBy"] = covers.map(Int.init) }
    return reply
  }

  /// What changed in a window under a lease since `after_seq`, from the helper's log of it (ChangeLog): entries
  /// with a kind, a count, what saw them and, when a short read gave them, a role and a label. Never a value. With
  /// `timeout_ms` the call holds until an entry is newer, for `ChangeLog.maxHold` at most. The reply names what feeds
  /// the log and never says that a window is unchanged: an app may post nothing for a change.
  ///
  /// Judged as a read of the window is (`axTree`): the screen is not locked, the window is there, and its app is
  /// not hidden under the rules this request states. Once answered, the connection that asked is told the next
  /// time the window changes (`window_dirty`), once; one that is refused here is told nothing.
  ///
  /// The first answered request for a window under a lease is what begins its log and its app's observer
  /// (`ChangeWatch.answer`): a lease alone begins neither, so a client that never sends `changes` has no app
  /// observed for it. The lease is looked at again once the log is begun: one that a stop, a lock or a client that
  /// went away ended meanwhile leaves no log and no observer behind it.
  func changesSince(_ r: Request, client: String?) throws -> JSON {
    if Session.shared.locked { throw ScreenError(.locked, "the screen is locked or asleep") }
    let asked = try r.changesOptions()
    guard let w = Windows.info(asked.window, systemChrome: try r.systemChrome()) else { throw ScreenError(.noWindow, "window \(asked.window) is gone") }
    if hiddenApps.contains(w.bundle) {
      if let client { changeWatch.gone(client: client, window: asked.window) }
      throw ScreenError(.hiddenApp, "\(w.app) is hidden from agents")
    }
    axWatch.refresh(pid: w.pid)
    return try changeWatch.answer(window: asked.window, pid: w.pid, after: asked.after, timeout: asked.timeout, client: client) { [self] in
      !Session.shared.locked && leases.lease(forWindow: asked.window) != nil
    }.json
  }

  static func axViewport(clip: CGRect?, ref: String?, systemChrome: Bool, scoped: () -> CGRect) -> CGRect? {
    clip != nil && ref != nil && !systemChrome ? scoped() : clip
  }

  func axTree(_ r: Request) throws -> JSON {
    if Session.shared.locked { throw ScreenError(.locked, "the screen is locked or asleep") }
    guard AXIsProcessTrusted() else { throw ScreenError(.noGrant, "Accessibility is not granted; run clara-screen doctor") }
    let wid = try r.require(r.windowID("window"), "window")
    guard let w = Windows.info(wid, systemChrome: try r.systemChrome()) else { throw ScreenError(.noWindow, "window \(wid) is gone") }
    if hiddenApps.contains(w.bundle) { throw ScreenError(.hiddenApp, "\(w.app) is hidden from agents") }
    if w.minimized { throw ScreenError(.minimized, "window \(wid) is minimized") }
    // The menu bar's own window has no app menus behind it: asked for a menu bar, it gives its status items, as a
    // plain read of it does.
    let wantsMenubar = r.bool("menubar") ?? false
    let statusBar = w.systemChrome && StatusBar.isMenuBar(w, displays: Windows.displayFrames())
    let menubar = wantsMenubar && !statusBar
    let inline = r.bool("inline") == true
    let maxDepth = min(80, max(1, r.int("max_depth") ?? 40))
    func nonEmpty(_ k: String) -> String? { r.string(k).flatMap { $0.trimmingCharacters(in: .whitespaces).isEmpty ? nil : $0 } }
    let ref = nonEmpty("ref"), query = nonEmpty("query"), role = nonEmpty("role")
    let within = nonEmpty("within"), withinRole = nonEmpty("within_role")
    let maxBytes = AXTree.byteBudget(r.int("max_bytes"), scoped: ref != nil)
    let exactName = nonEmpty("exact_name")
    let skeleton = r.bool("skeleton") ?? false
    if (within != nil || withinRole != nil), ref != nil || wantsMenubar || skeleton {
      throw ScreenError(.badRequest, "within cannot be combined with ref, menubar or skeleton")
    }
    // Labels and values whole instead of cut at the listing width (hello says `ax_full_text` for a helper that reads this).
    let wholeText = r.bool("full") ?? false
    // On a query read, the part of a cut text around the match, in a part of its own (`match="…"`). Asked for by a
    // caller that reads the lines itself; one that takes a name from them never asks, and gets the lines it always got.
    let excerpt = (r.bool("excerpt") ?? false) && query != nil
    // Past the visible part of the window too: elements outside it are listed and marked (hello says `ax_offscreen`).
    let offscreen = r.bool("offscreen") ?? false
    // `in: web` keeps a whole-window read to the page inside it (hello says `ax_web_scope`).
    let webOnly = try AXTree.webScope(r.raw["in"] == nil ? nil : r.string("in") ?? "", ref: ref != nil, menubar: wantsMenubar, skeleton: skeleton)
    if r.raw["exact_name"] != nil, exactName == nil || ref != nil || query != nil || wantsMenubar {
      throw ScreenError(.badRequest, "exact_name needs a name, with or without role, for a whole-window read: not with ref, query or menubar")
    }
    let gen = refs.observe(wid, size: w.frame.size).generation
    // Filtered and scoped reads are cached apart from full ones. The window number leads, for invalidate.
    let key = ["\(wid)", "\(gen)", "\(menubar)", "\(maxBytes)", "\(maxDepth)", "\(inline)", "\(skeleton)", "\(wholeText)", "\(excerpt)", "\(offscreen)", "\(webOnly)", ref ?? "", query ?? "", role ?? "", within ?? "", withinRole ?? ""].joined(separator: "/\u{1F}")
    // A read of the app's menu bar names the dialog of the app for which a press on one of its commands would be
    // held back (menuBarReadFields): the menus are the dialog's until it is answered, so a caller that finds its
    // command disabled there knows where to act instead. Asked as things stand now, cached text or not.
    func beside() -> JSON { runner.menuBarReadFields(w, menubar: menubar, ref: ref) }
    // Even a three-second cached tree can miss a newly launched status item or its open menu.
    let cacheTree = exactName == nil && within == nil && withinRole == nil && !statusBar
    if cacheTree, r.bool("fresh") != true, let c = cacheLock.withLock({ axCache[key] }), Date().timeIntervalSince(c.at) < 3 {
      var reply: JSON = ["text": c.text, "refs": c.refs, "generation": gen, "truncated": c.truncated, "clipped": c.clipped, "cached": true,
                         "window": Int(wid)]
      if let e = c.element { reply["element"] = e }
      if c.omitted > 0 { reply["omitted"] = c.omitted }
      if c.offscreen > 0 { reply["offscreen"] = c.offscreen }
      if let appleMenu = c.appleMenu { reply["apple_menu"] = appleMenu }
      if let pageURL = c.pageURL { reply["url"] = pageURL }
      reply.merge(beside()) { _, said in said }
      return reply
    }
    let t0 = Date()
    // A Chromium or Electron app is asked for its pages before every read that was not cached, since it can stop
    // giving them while it runs, and after a write the page is waited for. A menu bar and system chrome hold no
    // page: the app is asked all the same, and nothing is waited for.
    let wantsPage = !wantsMenubar && !w.systemChrome
    let web = AX.askForWebContent(w, awaitPage: wantsPage)
    let root: AXUIElement?
    var answered = true
    if let ref {
      let e = try refs.resolve(ref, window: wid)
      guard AX.info(e.e) != nil else {
        refs.drop(ref, window: wid)
        throw ScreenError(.staleRef, "\(ref) is no longer in the window; read it again")
      }
      root = e.e
    } else if menubar {
      root = AX.menuBar(pid: w.pid)
    } else if w.systemChrome {
      root = AX.root(window: w)
    } else {
      (root, answered) = AX.windowRead(w)
    }
    // The menu bar's own window belongs to the window server, which has no accessibility tree: its status items are
    // read from the processes that own them (StatusItems), and each app's menus through that app.
    var status: StatusItems.Read?
    var statusShift: CGVector?
    if root == nil, ref == nil, statusBar {
      let read = StatusItems.read()
      if !read.items.isEmpty, let shift = StatusBar.shift(items: read.items.map(\.frame), menubar: w.frame, displays: Windows.displayFrames()) {
        status = read; statusShift = shift
      }
    }
    if root == nil, status == nil {
      if !menubar, ref == nil, let parent = AX.sheetParent(of: w) {
        // A successful empty observation can carry the redirect through clients that filter error fields.
        // Mark it incomplete so it cannot prove a control absent.
        var hint = Self.pixelFallback(w)
        hint["text"] = ""; hint["refs"] = 0; hint["truncated"] = true
        hint["sheet_in_parent_window"] = Int(parent)
        return hint
      }
      if !menubar {
        throw ScreenError.noAxWindow(w, for: .read, answered: answered)
      }
      throw ScreenError(.noWindow, "\(w.app) exposes no accessibility menu bar for \(wid)")
    }
    let focused = AX.focusedElement(pid: w.pid)
    // Menus report 0×0 frames while closed, and so does a background-launched app's whole menu bar.
    // Frames on lines are window-local; menu bar frames are on the screen, so they carry none. A read gets 6 seconds,
    // or the `max_ms` of a caller that cannot wait that long, counted from where this read began (hello says
    // `ax_max_ms`): it then answers with what it has read by then, marked `timed_out`.
    let options = AXTree.Options(allowZeroFrame: menubar, query: query, role: role, exactName: exactName, includeRoot: ref != nil,
                                 inline: inline, windowFrame: menubar ? nil : w.frame, skeleton: skeleton, breadcrumbs: true,
                                 collapseAppleMenu: menubar, full: wholeText, excerpt: excerpt, webOnly: webOnly, offscreen: offscreen,
                                 within: within, withinRole: withinRole,
                                 deadline: AXTree.walkDeadline(began: t0, now: Date(), maxMs: r.int("max_ms")))
    // What is open over a whole window (sheets, dialogs, popovers, a menu) leads the text. A context or pop-up menu is
    // not in the window's tree, so it is also read in full after the window.
    let windowRoot = w.systemChrome ? nil : root
    let open = ref == nil && !menubar && exactName == nil && status == nil ? AX.openSurfaces(window: w, root: windowRoot) : []
    let menu = open.first { (AX.attr($0, kAXRoleAttribute) as? String) == kAXMenuRole }
    let surface = ref == nil && !menubar && status == nil ? (exactName == nil ? menu : AX.openMenu(window: w, root: windowRoot)).map(El.init) : nil
    // An auto-hidden Dock's AXList sits just beyond the display edge, so skip frame clipping for off-screen chrome.
    // A status item's open menu extends below the strip. Its ref already scopes this read.
    let clip: CGRect? = (menubar || (statusBar && ref != nil) || (w.systemChrome && !w.onscreen)) ? nil : w.frame
    let res: AXTree.Result
    if let status, let statusShift {
      // A made-up root (never listed, so it gets no ref) holds every process's items.
      let source = StatusBarAX(items: status.items.map(\.element), frame: w.frame, shift: statusShift)
      res = AXTree.render(root: source.root, source: source, clip: clip, maxBytes: maxBytes, maxDepth: maxDepth, options: options) {
        self.refs.ref(for: $0, window: wid, info: $1)
      }
    } else {
      let root = root!
      // A read by ref starts below the window: what it is shown in, and what is above it, are read on the way up.
      var above: [AXTree.Above] = []
      let viewport = Self.axViewport(clip: clip, ref: ref, systemChrome: w.systemChrome) {
        let placed = AX.placed(root, window: w, deadline: options.deadline)
        above = placed.above
        return placed.viewport
      }
      res = AXTree.render(root: El(e: root), source: LiveAX(focused: focused), clip: viewport,
                          maxBytes: maxBytes, maxDepth: maxDepth, options: options, surface: surface, surfaces: open.map(El.init),
                          above: above) {
        self.refs.ref(for: $0, window: wid, info: $1)
      }
      // A page in the tree is what shows that an app marked only by a web engine in a helper app draws pages itself.
      if res.webAreas > 0 { AX.sawPage(in: w) }
    }
    let surfaces: [JSON] = res.surfaces.map { s in
      var j: JSON = ["ref": s.ref, "role": s.info.role, "label": AXTree.displayLabel(s.info)]
      if !s.info.subrole.isEmpty { j["subrole"] = s.info.subrole }
      if let f = s.info.frame {
        j["frame"] = rectJSON(f)
        j["localFrame"] = rectJSON(CGRect(x: f.minX - w.frame.minX, y: f.minY - w.frame.minY, width: f.width, height: f.height))
      }
      return j
    }
    // One element's own text, as the app has it, beside its line: the element a ref names, whole within the read's
    // bytes, or the only match of a search when its line shows that text only in part, up to a small fixed size.
    var named: (ref: String, e: AXUIElement)?
    if let ref, let root {
      named = (ref, root)
    } else if let sole = res.soleRef, let hit = try? refs.resolve(sole, window: wid) {
      named = (sole, hit.e)
    }
    let elementBytes = AXTree.elementBytes(maxBytes: maxBytes, sole: ref == nil)
    let element = named.flatMap { AX.elementJSON($0.e, ref: $0.ref, window: w.frame, focused: focused, maxBytes: elementBytes) }
    let fullRead = role == nil && query == nil && exactName == nil && !skeleton
    let checkParent = res.refs == 0 && ref == nil && !menubar && (fullRead || res.truncated || res.visited == 1)
    let parent = checkParent && !res.timedOut ? AX.sheetParent(of: w, popoverOnly: !fullRead) : nil
    // A whole-window read of a Chromium or Electron app's window that has no page says so in a closing line and in
    // `no_page`, with the reason as far as it can be known here: the app was just asked for its pages, so the same
    // read may find one, or the window is not showing, where such an app builds no page. The window's own tree is
    // looked through for a page only when the read came to none. The line is left out where it would take the text
    // past the bytes asked for, and `no_page` says why all the same.
    //
    // A window that an earlier read or act found without its page keeps saying so once it is showing, until a page
    // is in its tree or has had its time to come: the gate remembers that by window (WebContentGate.missing).
    var covers: [UInt32] = []
    let noPage = wantsPage && ref == nil
      ? AX.webContent.missing(in: w, look: web, metPage: res.webAreas > 0,
                              covered: { covers = Windows.occludedBy(wid, region: w.frame); return !covers.isEmpty })
      : nil
    // A fresh miss also replaces a previous hit. Exact-name reads have no cache key of their own. A read without its
    // page is not kept: the next one may have it.
    if cacheTree {
      cacheLock.withLock {
        axCache[key] = !checkParent && noPage == nil && res.cacheable && (status?.skipped ?? 0) == 0
          ? Cached(text: res.text, refs: res.refs, truncated: res.truncated, omitted: res.omitted, clipped: res.clipped,
                   offscreen: res.offscreen, element: element, appleMenu: res.appleMenu, pageURL: res.pageURL, at: Date()) : nil
      }
    }
    var reply: JSON = ["text": noPage?.closing(res.text, app: w.app, maxBytes: maxBytes) ?? res.text, "refs": res.refs, "generation": gen, "truncated": res.truncated,
                       "clipped": res.clipped, "cached": false, "window": Int(wid), "ms": Int(Date().timeIntervalSince(t0) * 1000)]
    if let noPage {
      var why = noPage.json
      // The windows that cover this one are named where they are what keeps the page out. The gate asks what
      // covers the window of a page that was just asked for as well, and that read names none, as before.
      if case .hidden = noPage, !covers.isEmpty { why["occluded_by"] = covers.map(Int.init) }
      reply["no_page"] = why
    }
    // What the read cost beside its time: the nodes the walk touched, listed or not. A cached reply took no walk.
    reply["visited"] = res.visited
    if let parent { reply["sheet_in_parent_window"] = Int(parent); reply["truncated"] = true }
    if let element { reply["element"] = element }
    if let uniqueRef = res.uniqueRef { reply["unique_ref"] = uniqueRef }
    if !surfaces.isEmpty { reply["surfaces"] = surfaces }
    if res.omitted > 0 { reply["omitted"] = res.omitted }
    // What a clipped read left outside the visible part of the window, and elements that did not answer.
    if res.offscreen > 0 { reply["offscreen"] = res.offscreen }
    if res.unanswered > 0 { reply["unanswered"] = res.unanswered }
    if res.timedOut { reply["timed_out"] = true }
    // A read of the menu bar names the item it kept shut as the Apple menu, by its title or by standing first in the
    // bar, so a caller that follows a path of names keeps out of the same item whatever it is titled.
    if let appleMenu = res.appleMenu { reply["apple_menu"] = appleMenu }
    if let pageURL = res.pageURL { reply["url"] = pageURL }
    if let loading = res.loading { reply["loading"] = loading }
    reply.merge(beside()) { _, said in said }
    if let status, let statusShift {
      reply["status_items"] = status.items.count
      reply["status_ms"] = status.ms
      // Frames moved from the display accessibility reports the items on to this one's bar: right for a look and a
      // point click here, while a press by ref goes to the item itself.
      if statusShift != .zero { reply["status_items_mirrored"] = true }
      if status.skipped > 0 { reply["status_hosts_skipped"] = status.skipped }
    }
    return reply
  }

  /// What a caller needs to go on by pixels when a window has no accessibility tree: where it is and whose it is,
  /// so a look or a point click needs no windows call first.
  static func pixelFallback(_ w: WindowInfo) -> JSON {
    var j: JSON = ["window": Int(w.id), "frame": rectJSON(w.frame), "app": w.app, "title": w.title, "fallback": "look"]
    if w.systemChrome { j["system_chrome"] = true }
    return j
  }

  /// Restore, minimize, close, move or resize a window through accessibility, then report what it became.
  func windowManage(_ r: Request) throws -> JSON {
    if Session.shared.locked { throw ScreenError(.locked, "the screen is locked or asleep") }
    guard AXIsProcessTrusted() else { throw ScreenError(.noGrant, "Accessibility is not granted; run clara-screen doctor") }
    let wid = try r.require(r.windowID("window"), "window")
    guard let w = Windows.info(wid) else { throw ScreenError(.noWindow, "window \(wid) is gone") }
    if hiddenApps.contains(w.bundle) { throw ScreenError(.hiddenApp, "\(w.app) is hidden from agents") }
    let actions = ["restore", "minimize", "close", "move", "resize"]
    guard let action = r.string("action"), actions.contains(action) else {
      throw ScreenError(.badRequest, "window_manage needs action: one of \(actions.joined(separator: ", "))")
    }
    // Arguments first, so a bad request changes nothing.
    var point = CGPoint.zero, size = CGSize.zero
    if action == "move" {
      guard let x = r.double("x"), let y = r.double("y"), x.isFinite, y.isFinite else { throw ScreenError(.badRequest, "move needs finite x and y") }
      point = CGPoint(x: x, y: y)
    }
    if action == "resize" {
      guard let wd = r.double("width"), let ht = r.double("height"), wd.isFinite, ht.isFinite, wd > 0, ht > 0 else {
        throw ScreenError(.badRequest, "resize needs finite width and height above 0")
      }
      size = CGSize(width: wd, height: ht)
    }
    // Like input, managing a window needs core's lease on it: a caller that skips core cannot close or move windows.
    // A minimized window can be leased (Windows.info lists it), so restore works under the lease too.
    _ = try leases.check(lease: r.string("lease"), window: wid, foreground: false, now: Date())
    // By its number alone, as window_frame finds it. A frame or title match is enough to read a window, and here
    // could close another one of the same app.
    let found = AX.windowRead(pid: w.pid, id: w.id)
    guard let el = found.element else { throw ScreenError.noAxWindow(w, for: .manage(action), answered: found.answered) }
    let focusBefore = Focus.focusedPid()
    func set(_ attr: String, _ v: CFTypeRef) throws {
      let err = AXUIElementSetAttributeValue(el, attr as CFString, v)
      if err != .success { throw ScreenError(.failed, "\(w.app) refused \(action) (AXError \(err.rawValue))") }
    }
    switch action {
    case "restore": try set(kAXMinimizedAttribute, kCFBooleanFalse)
    case "minimize": try set(kAXMinimizedAttribute, kCFBooleanTrue)
    case "close":
      guard let b = AX.attr(el, kAXCloseButtonAttribute), CFGetTypeID(b) == AXUIElementGetTypeID() else {
        throw ScreenError(.failed, "window \(wid) has no close button")
      }
      let outcome = AX.perform(b as! AXUIElement, kAXPressAction, timeout: 2)
      if outcome.isDenied { throw ScreenError(.noGrant, "Accessibility is not granted; run clara-screen doctor") }
      switch outcome {
      case .ok, .stillRunning: break
      case .unsupported(let why), .failed(let why): throw ScreenError(.failed, "close failed: \(why)")
      }
    case "move":
      guard let v = AXValueCreate(.cgPoint, &point) else { throw ScreenError(.failed, "no position value") }
      try set(kAXPositionAttribute, v)
    default:
      guard let v = AXValueCreate(.cgSize, &size) else { throw ScreenError(.failed, "no size value") }
      try set(kAXSizeAttribute, v)
    }
    invalidate(wid)
    // Wait briefly for the window server to show the change (minimizing animates).
    var after = Windows.info(wid)
    for _ in 0..<12 {
      let done: Bool = switch action {
      case "restore": after.map { !$0.minimized } ?? false
      case "minimize": after?.minimized == true
      case "close": after == nil
      default: after.map { $0.frame != w.frame } ?? false
      }
      if done { break }
      Thread.sleep(forTimeInterval: 0.05)
      after = Windows.info(wid)
    }
    // Restoring can bring the app forward; the user's front app goes back.
    if let focusBefore, focusBefore != w.pid, Focus.focusedPid() == w.pid { _ = Focus.activate(focusBefore) }
    var reply: JSON = ["window": Int(wid), "action": action, "closed": after == nil, "minimized": after?.minimized ?? false]
    if let after {
      reply["frame"] = rectJSON(after.frame)
      reply["generation"] = refs.observe(wid, size: after.frame.size).generation
    } else {
      refs.forget(wid)
    }
    return reply
  }

  private func invalidate(_ w: UInt32) {
    cacheLock.withLock { axCache = axCache.filter { !$0.key.hasPrefix("\(w)/") } }
  }

  func leaseSet(_ r: Request, client: String? = nil) throws -> JSON {
    let id = try r.require(r.string("lease"), "lease")
    guard let agent = Agent.parse(r.raw["agent"]) else { throw ScreenError(.badRequest, "agent {name, colour} is required") }
    let fg = r.bool("foreground") ?? false
    let prompt = try r.flag("prompt_foreground", default: true)
    let chrome = try r.systemChrome()
    let window = r.windowID("window")
    if r.raw["window"] != nil, window == nil { throw ScreenError(.badRequest, "window must be a window number") }
    guard fg != (window != nil) else { throw ScreenError(.badRequest, "lease_set takes window or foreground: true") }
    let expires = r.double("expires").map { Date(timeIntervalSince1970: $0 / 1000) } ?? Date().addingTimeInterval(60)
    var info: WindowInfo?
    if let window {
      guard let w = Windows.info(window, systemChrome: chrome) else { throw ScreenError(.noWindow, "window \(window) is gone") }
      if hiddenApps.contains(w.bundle) { throw ScreenError(.hiddenApp, "\(w.app) is hidden from agents") }
      info = w
    }
    let lease = Lease(id: id, agent: agent, window: window, expires: expires)
    var reply: JSON = [:]
    if fg {
      // Asks an active user first (Runner.setForegroundLease); this call waits for their answer.
      let granted = try runner.setForegroundLease(lease, prompt: prompt, reason: r.string("reason"), client: client, connected: server.isConnected)
      dropped(granted.displaced)
      reply["foreground_grant"] = granted.grant.rawValue
      log("foreground lease \(id) for \(agent.name): \(granted.grant.rawValue)")
    } else {
      // Each client (a core on its own connection) knows only its own leases: another one's live window is refused here.
      dropped(try leases.set(lease, client: client, now: Date(), connected: server.isConnected))
    }
    if let info {
      overlay.outline(lease: id, agent: agent, window: info)
      let gen = refs.observe(info.id, size: info.frame.size).generation
      trackLock.withLock { tracked[id] = info.frame; announced[info.id] = announced[info.id] ?? gen }
    }
    if fg { overlay.foregroundBorder(agent) }
    reply["armed"] = leases.armed
    return reply
  }

  func cursor(_ r: Request) throws -> JSON {
    guard let agent = Agent.parse(r.raw["agent"]) else { throw ScreenError(.badRequest, "agent is required") }
    let full = leases.agent(id: agent.id) ?? agent
    let window = r.windowID("window").flatMap { Windows.info($0) }
    overlay.cursor(agent: full, window: window, label: r.string("label"), visible: r.bool("visible") ?? true)
    return [:]
  }

  // MARK: stop, leases ending, watchers

  func stop(reason: String) {
    FileManager.default.createFile(atPath: stoppedFlag, contents: Data(reason.utf8))
    // Every client is told before the leases end, as for a stop on one agent: the input that ends with them is
    // refused after that on the same connection, so its client can say why.
    let gone = leases.stop { server.broadcast(["event": "stop_key", "reason": reason]) }
    overlay.stopped(true)
    notes.clear()
    runner.foregroundStopped()
    // After the stop's own work: the menus that acts opened are closed from a worker, so the stop waits for no app.
    runner.menusStopped()
    streams.stopAll(ScreenError(.stopped, "screen control is stopped"))
    // A stop does not pass through `dropped`: every change log and every observer ends here.
    changeWatch.unwatchAll(ScreenError(.stopped, "screen control is stopped"))
    trackLock.withLock { tracked = [:] }
    log("stopped (\(reason)); ended \(gone.count) leases")
  }

  func arm() {
    try? FileManager.default.removeItem(atPath: stoppedFlag)
    leases.arm()
    overlay.stopped(false)
    server.broadcast(["event": "armed", "armed": true])
  }

  func stopAgent(_ id: String) {
    // Every client is told before the leases end, so the input that ends with them is explained as the stop it is.
    let gone = leases.stop(agent: id) { held in server.broadcast(["event": "agent_stop", "agent": id, "leases": held.map(\.id)]) }
    overlay.hide(agent: id, linger: false)
    notes.clear(agent: id)
    runner.revokeForegroundGrant(agent: id)
    // Before its leases are dropped, so that its menus are closed for the stop and not for a lease that ended.
    runner.menusStopped(agent: id)
    dropped(gone)
  }

  /// A client's connection ended: what it held ends with it now, not when another client next asks for it. The
  /// input it has in flight ends with its lease, at the next key or pointer event.
  func clientGone(_ client: String) {
    // The watches on the front that it armed and had not read end with it, as its leases do: nothing is brought
    // forward for an act nobody is there to answer for.
    runner.endWatches(client: client)
    // What it asked the change log about: a window it was the last to ask about is observed no longer.
    changeWatch.gone(client: client)
    let gone = leases.clear(client: client)
    guard !gone.isEmpty else { return }
    log("a client went away; ended \(gone.count) leases")
    dropped(gone)
  }

  @discardableResult
  private func dropped(_ ls: [Lease]) -> ForegroundHandback {
    var handback = ForegroundHandback()
    for l in ls {
      runner.menusLeaseEnded(l)
      if l.foreground { overlay.foregroundBorder(nil); handback = runner.foregroundHandback(l) } else { overlay.removeOutline(lease: l.id) }
      trackLock.withLock { tracked[l.id] = nil }
      // The window's change log ends with its lease, unless another lease has taken the window over.
      if let w = l.window, leases.lease(forWindow: w) == nil { changeWatch.unwatch(window: w) }
    }
    let holders = Set(leases.all.map(\.agent.id))
    for id in Set(ls.map(\.agent.id)) where !holders.contains(id) { overlay.hide(agent: id) }
    return handback
  }

  private func watchLeases() {
    dropped(leases.expire(now: Date()))
    for l in leases.all {
      guard let wid = l.window else { continue }
      guard let w = Windows.info(wid) else {
        refs.forget(wid)
        // Said before the lease and its log end, so that a call held on the window answers with it.
        changes.append(ChangeNote(kind: .closed, source: .poll), window: wid)
        _ = leases.clear(l.id); dropped([l])
        server.broadcast(["event": "window_changed", "window": Int(wid), "closed": true])
        continue
      }
      let (gen, changed) = refs.observe(wid, size: w.frame.size)
      if changed { invalidate(wid) }
      // Compare with what was last announced, since an act, capture or AX read may have seen the resize first.
      let last = trackLock.withLock { () -> Int? in let l = announced[wid]; announced[wid] = gen; return l }
      if let last, last != gen { server.broadcast(["event": "window_changed", "window": Int(wid), "generation": gen]) }
      let moved = trackLock.withLock { () -> Bool in let m = tracked[l.id] != w.frame; tracked[l.id] = w.frame; return m }
      if moved || changed { overlay.outline(lease: l.id, agent: l.agent, window: w) }
      // What the tick saw of the window goes into its change log, when a caller asked for one, for an app that
      // posts nothing: the log leaves out what a notification said already.
      if changed { changes.append(ChangeNote(kind: .resized, source: .poll), window: wid) } else if moved { changes.append(ChangeNote(kind: .moved, source: .poll), window: wid) }
    }
    // An app that quit takes its observer with it at once; its windows' leases end as the windows go. Signal 0
    // sends nothing: it asks whether the process is there.
    for pid in changeWatch.observed where kill(pid, 0) != 0 && errno == ESRCH { changeWatch.retire(pid: pid) }
    overlay.restack()
  }

  /// Forget refs and cached trees of windows that are gone.
  private func prune() {
    for wid in refs.windowIDs where Windows.info(wid) == nil { refs.forget(wid); invalidate(wid) }
    let cutoff = Date().addingTimeInterval(-30)
    cacheLock.withLock { axCache = axCache.filter { $0.value.at > cutoff } }
    let held = Set(leases.all.compactMap(\.window))
    trackLock.withLock { announced = announced.filter { held.contains($0.key) } }
  }

  private func watchGrants() {
    precondition(Thread.isMainThread)
    grantWatch.tick(tapRunning: tap.running, startTap: { _ = self.tap.start() }) { now in
      self.server.broadcast(["event": "grants", "ax": now.ax, "screen": now.screen])
    }
  }
}

func log(_ s: String) {
  let line = ISO8601DateFormatter().string(from: Date()) + " " + s + "\n"
  FileHandle.standardError.write(Data(line.utf8))
}
