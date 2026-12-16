// What a browser is asked through Apple events, and what the opener reads of the desktop: the macOS side of
// ScreenCore's BrowserOpen. Every event goes to one process by its pid, so two processes of one browser are
// never confused. None is sent before macOS has said the helper may: that is asked with
// AEDeterminePermissionToAutomateTarget, which carries no command, and every send forbids a consent prompt of
// its own, so a person who answers late allows the next call and nothing that was waiting.
import AppKit
import CoreServices
import ScreenCore

/// A four-character code as the Apple Event Manager has it.
private func code(_ s: String) -> UInt32 { s.utf8.reduce(0) { ($0 << 8) | UInt32($1) } }

/// The terms of the browsers' scripting dictionaries that are used here, and of the Apple Event Manager.
private enum Term {
  static let core = code("core"), get = code("getd"), set = code("setd"), make = code("crel"), count = code("cnte")
  static let direct = code("----"), data = code("data"), kind = code("kocl"), properties = code("prdt")
  static let insertionLoc = code("insh"), insertionLocType = code("insl"), insertObj = code("kobj"), insertPos = code("kpos"), insertEnd = code("end ")
  static let errorNumber = code("errn"), errorText = code("errs")
  static let want = code("want"), form = code("form"), key = code("seld"), from = code("from")
  static let property = code("prop"), byID = code("ID  "), byIndex = code("indx"), all = code("all ")
  static let specifier = code("obj "), record = code("reco"), list = code("list"), rectangle = code("qdrt")
  static let integer = code("long"), real = code("doub"), any = code("****")
  static let texts: Set<UInt32> = [code("utxt"), code("TEXT"), code("utf8"), code("ut16")]
  static let window = code("cwin"), document = code("docu")
  static let id = code("ID  "), index = code("pidx"), bounds = code("pbnd"), nameProp = code("pnam")
  /// A document/tab's address and tab terms in the Safari and Chromium families.
  static let safariURL = code("pURL"), safariTab = code("bTab"), safariCurrentTab = code("cTab")
  static let chromiumURL = code("URL "), chromiumTab = code("CrTb"), activeTab = code("acTa"), activeTabIndex = code("acTI")

  static func name(_ c: UInt32) -> String {
    String(decoding: [24, 16, 8, 0].map { UInt8((c >> $0) & 0xff) }.map { (0x20...0x7e).contains($0) ? $0 : 0x3f }, as: UTF8.self)
  }
}

/// The Apple Event Manager's answers that mean something here.
private enum Status {
  static let notPermitted = -1743, wouldAsk = -1744, noProcess = -600, connectionInvalid = -609
  static let noSuchObject = -1728, illegalIndex = -1719, coercionFailed = -1700
}

final class MacBrowserScripting: BrowserScripting {
  /// One question to the person at a time for a browser, shared by every call that waits for the answer.
  private final class Ask {
    private let done = DispatchGroup()
    private let lock = NSLock()
    private var status: Int?
    init() { done.enter() }
    func finish(_ s: Int) { lock.withLock { status = s }; done.leave() }
    func wait(_ seconds: TimeInterval) -> Int? {
      done.wait(timeout: .now() + seconds) == .success ? lock.withLock { status } : nil
    }
  }
  private let lock = NSLock()
  private var asking: [String: Ask] = [:]

  // MARK: permission

  /// macOS's answer to whether this helper may send events to a process, with or without asking the person.
  private static func determine(pid: Int32, ask: Bool) -> Int {
    let target = NSAppleEventDescriptor(processIdentifier: pid)
    return withExtendedLifetime(target) {
      guard let address = target.aeDesc else { return Status.coercionFailed }
      return Int(AEDeterminePermissionToAutomateTarget(address, Term.any, Term.any, ask))
    }
  }

  func permission(pid: Int32, wait: TimeInterval) -> AutomationPermission {
    switch Self.determine(pid: pid, ask: false) {
    case 0: return .allowed
    case Status.notPermitted: return .denied
    case Status.noProcess: return .gone
    case Status.wouldAsk: break
    case let other: return .unknown(other)
    }
    // The person has not been asked about this browser, or is being asked now. The question blocks until they
    // answer, however long that is, so it has a thread of its own and this call waits for it only so long.
    let bundle = Windows.bundle(pid)
    let ask = lock.withLock { () -> Ask in
      if let a = asking[bundle] { return a }
      let a = Ask()
      asking[bundle] = a
      Thread.detachNewThread { [self] in
        let status = Self.determine(pid: pid, ask: true)
        lock.withLock { asking[bundle] = nil }
        log("automation: the person was asked about \(bundle): \(status == 0 ? "allowed" : "error \(status)")")
        a.finish(status)
      }
      return a
    }
    guard let status = ask.wait(wait) else { return .unanswered }
    switch status {
    case 0: return .allowed
    case Status.notPermitted, Status.wouldAsk: return .denied
    case Status.noProcess: return .gone
    default: return .unknown(status)
    }
  }

  // MARK: events

  /// One event to a process, and its direct answer. Waits for the reply, lets the browser show nothing of its own,
  /// and never raises a consent prompt: without permission it fails as `denied` with nothing delivered.
  private func send(_ event: UInt32, to pid: Int32, timeout: TimeInterval, _ fill: (NSAppleEventDescriptor) throws -> Void) throws -> NSAppleEventDescriptor? {
    let target = NSAppleEventDescriptor(processIdentifier: pid)
    // Return id -1 lets the Apple Event Manager number the event; transaction 0 is no transaction.
    let message = NSAppleEventDescriptor(eventClass: Term.core, eventID: event, targetDescriptor: target, returnID: -1, transactionID: 0)
    try fill(message)
    var reply = AEDesc()
    let status: Int = withExtendedLifetime(message) {
      guard let desc = message.aeDesc else { return Status.coercionFailed }
      // kAEWaitReply | kAENeverInteract | kAEDoNotPromptForUserConsent. The timeout is in sixtieths of a second.
      return Int(AESendMessage(desc, &reply, AESendMode(0x0000_0003 | 0x0000_0010 | 0x0002_0000), Int(timeout * 60)))
    }
    guard status == 0 else {
      _ = AEDisposeDesc(&reply)
      switch status {
      case Status.notPermitted, Status.wouldAsk: throw ScriptFailure.denied
      case Status.noProcess, Status.connectionInvalid: throw ScriptFailure.gone
      case Status.coercionFailed: throw ScriptFailure.refused(code: status, message: "the request could not be built")
      default: throw ScriptFailure.unknown(code: status)
      }
    }
    // The descriptor owns the reply from here and disposes of it.
    let answer = NSAppleEventDescriptor(aeDescNoCopy: &reply)
    if let n = answer.paramDescriptor(forKeyword: Term.errorNumber)?.int32Value, n != 0 {
      switch Int(n) {
      case Status.notPermitted, Status.wouldAsk: throw ScriptFailure.denied
      default: throw ScriptFailure.refused(code: Int(n), message: answer.paramDescriptor(forKeyword: Term.errorText)?.stringValue ?? "")
      }
    }
    return answer.paramDescriptor(forKeyword: Term.direct)
  }

  /// An object specifier: a record of what is wanted, how it is named, its name and what it is in.
  private func specifier(want: UInt32, form: UInt32, key: NSAppleEventDescriptor, in container: NSAppleEventDescriptor = .null()) throws -> NSAppleEventDescriptor {
    let r = NSAppleEventDescriptor.record()
    r.setDescriptor(NSAppleEventDescriptor(typeCode: want), forKeyword: Term.want)
    r.setDescriptor(NSAppleEventDescriptor(enumCode: form), forKeyword: Term.form)
    r.setDescriptor(key, forKeyword: Term.key)
    r.setDescriptor(container, forKeyword: Term.from)
    guard let s = r.coerce(toDescriptorType: Term.specifier) else {
      throw ScriptFailure.refused(code: Status.coercionFailed, message: "the request could not be built")
    }
    return s
  }
  private func property(_ p: UInt32, of container: NSAppleEventDescriptor) throws -> NSAppleEventDescriptor {
    try specifier(want: Term.property, form: Term.property, key: NSAppleEventDescriptor(typeCode: p), in: container)
  }
  /// A window by the id the browser gave it, in the form it gave it.
  private func window(_ id: ScriptingID) throws -> NSAppleEventDescriptor {
    let key: NSAppleEventDescriptor
    switch id {
    case .number(let n): key = NSAppleEventDescriptor(int32: n)
    case .text(let s): key = NSAppleEventDescriptor(string: s)
    }
    return try specifier(want: Term.window, form: Term.byID, key: key)
  }

  /// A window's id as the browser answers with it: a number or a text, kept in the form it came in.
  private static func id(_ d: NSAppleEventDescriptor?) throws -> ScriptingID {
    guard let d else { throw ScriptFailure.unreadable("no id in the answer") }
    if Term.texts.contains(d.descriptorType), let s = d.stringValue, !s.isEmpty { return .text(s) }
    if let n = d.coerce(toDescriptorType: Term.integer) { return .number(n.int32Value) }
    throw ScriptFailure.unreadable("an id of type \(Term.name(d.descriptorType))")
  }

  /// A rectangle as a browser answers with it, in global points from the top left of the main display.
  private static func rect(_ d: NSAppleEventDescriptor) -> CGRect? {
    // A QuickDraw rectangle is top, left, bottom, right, sixteen bits each.
    if d.descriptorType == Term.rectangle {
      let bytes = d.data
      guard bytes.count == 8 else { return nil }
      let v = bytes.withUnsafeBytes { p in (0..<4).map { CGFloat(p.loadUnaligned(fromByteOffset: $0 * 2, as: Int16.self)) } }
      return CGRect(x: v[1], y: v[0], width: v[3] - v[1], height: v[2] - v[0])
    }
    // A list is left, top, right, bottom, as a script shows a rectangle.
    if d.descriptorType == Term.list {
      guard d.numberOfItems == 4 else { return nil }
      let v = (1...4).compactMap { d.atIndex($0)?.coerce(toDescriptorType: Term.real)?.doubleValue }
      guard v.count == 4 else { return nil }
      return CGRect(x: v[0], y: v[1], width: v[2] - v[0], height: v[3] - v[1])
    }
    guard let q = d.coerce(toDescriptorType: Term.rectangle), q.descriptorType == Term.rectangle else { return nil }
    return rect(q)
  }

  func frontWindow(pid: Int32) throws -> ScriptingID? {
    let first = try specifier(want: Term.window, form: Term.byIndex, key: NSAppleEventDescriptor(int32: 1))
    let wanted = try property(Term.id, of: first)
    do {
      return try Self.id(try send(Term.get, to: pid, timeout: 3) { $0.setParam(wanted, forKeyword: Term.direct) })
    } catch ScriptFailure.refused(let n, _) where n == Status.noSuchObject || n == Status.illegalIndex {
      return nil   // it has no window
    }
  }

  func windowIDs(pid: Int32) throws -> [ScriptingID] {
    let every = try specifier(want: Term.window, form: Term.byIndex, key: NSAppleEventDescriptor(enumCode: Term.all))
    let wanted = try property(Term.id, of: every)
    do {
      guard let d = try send(Term.get, to: pid, timeout: 3, { $0.setParam(wanted, forKeyword: Term.direct) }) else { return [] }
      if d.descriptorType == Term.list {
        guard d.numberOfItems > 0 else { return [] }
        return try (1...d.numberOfItems).map { try Self.id(d.atIndex($0)) }
      }
      return [try Self.id(d)]
    } catch ScriptFailure.refused(let n, _) where n == Status.noSuchObject || n == Status.illegalIndex {
      return []
    }
  }

  func makeDocument(pid: Int32, url: String) throws {
    let properties = NSAppleEventDescriptor.record()
    properties.setDescriptor(NSAppleEventDescriptor(string: url), forKeyword: Term.safariURL)
    _ = try send(Term.make, to: pid, timeout: 8) {
      $0.setParam(NSAppleEventDescriptor(typeCode: Term.document), forKeyword: Term.kind)
      $0.setParam(properties, forKeyword: Term.properties)
    }
  }

  func makeWindow(pid: Int32) throws -> ScriptingID {
    guard let made = try send(Term.make, to: pid, timeout: 8, { $0.setParam(NSAppleEventDescriptor(typeCode: Term.window), forKeyword: Term.kind) }) else {
      throw ScriptFailure.unreadable("it made a window and did not name it")
    }
    // The answer names the window as the browser knows it from here on: by its id, as a rule.
    if made.descriptorType == Term.specifier {
      let fields = made.coerce(toDescriptorType: Term.record) ?? made
      if fields.forKeyword(Term.form)?.enumCodeValue == Term.byID, let key = fields.forKeyword(Term.key) {
        do { return try Self.id(key) } catch { throw ScriptFailure.unreadable("it made a window and named it in a form that is not read") }
      }
    }
    // Named some other way: it is asked for the id of what it named.
    do {
      let wanted = try property(Term.id, of: made)
      return try Self.id(try send(Term.get, to: pid, timeout: 3) { $0.setParam(wanted, forKeyword: Term.direct) })
    } catch {
      log("open_url: a window was made and its id was not read: answer of type \(Term.name(made.descriptorType)), then \(error)")
      throw ScriptFailure.unreadable("it made a window and did not give its id")
    }
  }

  func bounds(pid: Int32, window: ScriptingID) throws -> CGRect {
    let wanted = try property(Term.bounds, of: try self.window(window))
    guard let d = try send(Term.get, to: pid, timeout: 3, { $0.setParam(wanted, forKeyword: Term.direct) }) else {
      throw ScriptFailure.unreadable("no bounds in the answer")
    }
    guard let r = Self.rect(d) else {
      log("open_url: bounds came as type \(Term.name(d.descriptorType)), \(d.data.count) bytes, which is not read")
      throw ScriptFailure.unreadable("bounds of type \(Term.name(d.descriptorType))")
    }
    return r
  }

  func navigate(pid: Int32, family: BrowserFamily, window: ScriptingID, url: String) throws {
    let w = try self.window(window)
    let address: NSAppleEventDescriptor
    switch family {
    case .safari: address = try property(Term.safariURL, of: try property(Term.document, of: w))
    case .chromium: address = try property(Term.chromiumURL, of: try property(Term.activeTab, of: w))
    }
    _ = try send(Term.set, to: pid, timeout: 8) {
      $0.setParam(address, forKeyword: Term.direct)
      $0.setParam(NSAppleEventDescriptor(string: url), forKeyword: Term.data)
    }
  }

  private func tabCount(pid: Int32, family: BrowserFamily, window: NSAppleEventDescriptor) throws -> Int? {
    let tabClass = family == .safari ? Term.safariTab : Term.chromiumTab
    guard let d = try send(Term.count, to: pid, timeout: 3, {
      $0.setParam(window, forKeyword: Term.direct)
      $0.setParam(NSAppleEventDescriptor(typeCode: tabClass), forKeyword: Term.kind)
    }) else { return nil }
    guard let n = d.coerce(toDescriptorType: Term.integer) else { return nil }
    return Int(n.int32Value)
  }

  private func insertionAtEnd(of container: NSAppleEventDescriptor) throws -> NSAppleEventDescriptor {
    let r = NSAppleEventDescriptor.record()
    r.setDescriptor(container, forKeyword: Term.insertObj)
    r.setDescriptor(NSAppleEventDescriptor(enumCode: Term.insertEnd), forKeyword: Term.insertPos)
    guard let loc = r.coerce(toDescriptorType: Term.insertionLocType) else {
      throw ScriptFailure.refused(code: Status.coercionFailed, message: "the insertion location could not be built")
    }
    return loc
  }

  func makeTab(pid: Int32, family: BrowserFamily, window: ScriptingID, url: String) throws -> TabInfo? {
    let w = try self.window(window)
    let tabClass = family == .safari ? Term.safariTab : Term.chromiumTab
    let urlProp = family == .safari ? Term.safariURL : Term.chromiumURL
    let atEnd = try insertionAtEnd(of: w)
    let properties = NSAppleEventDescriptor.record()
    properties.setDescriptor(NSAppleEventDescriptor(string: url), forKeyword: urlProp)
    let made = try send(Term.make, to: pid, timeout: 8) {
      $0.setParam(NSAppleEventDescriptor(typeCode: tabClass), forKeyword: Term.kind)
      $0.setParam(atEnd, forKeyword: Term.insertionLoc)
      $0.setParam(properties, forKeyword: Term.properties)
    }
    // Once `make` returned, the tab exists in the browser. Any follow-up error selecting or reading it
    // must never throw `.refused` (which would falsely report that the window is unchanged); instead
    // leave selection confirmation to `verifySelectedTab` (which fails as `new_tab_unconfirmed`).
    let count = try? tabCount(pid: pid, family: family, window: w)
    var madeIndex: Int?
    var selectedOk = false
    if let made {
      if family == .safari {
        // Safari creates the new tab behind the current one unless current tab is updated to it.
        if let current = try? property(Term.safariCurrentTab, of: w),
           (try? send(Term.set, to: pid, timeout: 4) {
             $0.setParam(current, forKeyword: Term.direct)
             $0.setParam(made, forKeyword: Term.data)
           }) != nil {
          selectedOk = true
        }
        if let idxProp = try? property(Term.index, of: made),
           let got = try? send(Term.get, to: pid, timeout: 3, { $0.setParam(idxProp, forKeyword: Term.direct) }),
           let n = got.coerce(toDescriptorType: Term.integer) {
          madeIndex = Int(n.int32Value)
        }
      } else {
        if let count, count > 0 {
          if let activeIdx = try? property(Term.activeTabIndex, of: w),
             (try? send(Term.set, to: pid, timeout: 3) {
               $0.setParam(activeIdx, forKeyword: Term.direct)
               $0.setParam(NSAppleEventDescriptor(int32: Int32(count)), forKeyword: Term.data)
             }) != nil {
            selectedOk = true
          }
          madeIndex = count
        }
      }
    }
    if let idx = madeIndex ?? count, idx > 0 {
      return TabInfo(index: idx, count: count, url: url, title: nil, selected: selectedOk)
    }
    return nil
  }

  func selectedTab(pid: Int32, family: BrowserFamily, window: ScriptingID) throws -> TabInfo? {
    let w = try self.window(window)
    let tabProp = family == .safari ? Term.safariCurrentTab : Term.activeTab
    let urlProp = family == .safari ? Term.safariURL : Term.chromiumURL
    let current = try property(tabProp, of: w)
    let idxSpec: NSAppleEventDescriptor
    switch family {
    case .safari: idxSpec = try property(Term.index, of: current)
    case .chromium: idxSpec = try property(Term.activeTabIndex, of: w)
    }
    guard let idxDesc = try send(Term.get, to: pid, timeout: 3, { $0.setParam(idxSpec, forKeyword: Term.direct) }),
          let idxNum = idxDesc.coerce(toDescriptorType: Term.integer) else { return nil }
    let idx = Int(idxNum.int32Value)
    let count = try? tabCount(pid: pid, family: family, window: w)
    let url = (try? send(Term.get, to: pid, timeout: 3) { $0.setParam(try property(urlProp, of: current), forKeyword: Term.direct) })?.stringValue
    let title = (try? send(Term.get, to: pid, timeout: 3) { $0.setParam(try property(Term.nameProp, of: current), forKeyword: Term.direct) })?.stringValue
    return TabInfo(index: idx, count: count, url: url, title: title, selected: true)
  }

  func bringToFront(pid: Int32, window: ScriptingID) throws {
    let wanted = try property(Term.index, of: try self.window(window))
    _ = try send(Term.set, to: pid, timeout: 3) {
      $0.setParam(wanted, forKeyword: Term.direct)
      $0.setParam(NSAppleEventDescriptor(int32: 1), forKeyword: Term.data)
    }
  }
}

struct MacBrowserDesk: BrowserDesk {
  let leases: LeaseTable

  /// Everything the window server has for the process. `onscreen` is true for those that show as windows of the
  /// app, in stacking order and leading; the rest (minimized, on another desktop, without size, transparent) follow,
  /// so that a window which merely comes into view later is never taken for a new one. `real` says which of them a
  /// person would call a window of the app: an ordinary window of real size that is not transparent.
  func windows(pid: Int32) -> [DeskWindow] {
    let displays = Windows.displayFrames()
    func real(_ r: Windows.Raw) -> Bool {
      r.alpha > 0 && r.frame.width >= 40 && r.frame.height >= 40 && Windows.isAppWindow(r, displays: displays)
    }
    let shown = Windows.raw([.optionOnScreenOnly, .excludeDesktopElements]).filter { $0.pid == pid && $0.onscreen && real($0) }
    let seen = Set(shown.map(\.id))
    let rest = Windows.raw([.optionAll]).filter { $0.pid == pid && !seen.contains($0.id) }
    return shown.map { DeskWindow(id: $0.id, frame: $0.frame, onscreen: true, real: true) }
      + rest.map { DeskWindow(id: $0.id, frame: $0.frame, onscreen: false, real: real($0)) }
  }

  func frontPid() -> Int32? { Focus.focusedPid() }

  /// Input the helper's own watch saw, or any the hardware reported: either says a person is at the Mac.
  func userActive() -> Bool {
    if leases.userRecentlyActive(now: Date(), within: LeaseTable.userIdleInterval) { return true }
    guard let anyInput = CGEventType(rawValue: ~0) else { return false }
    return CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: anyInput) < LeaseTable.userIdleInterval
  }

  func raise(pid: Int32, window: UInt32) {
    guard AXIsProcessTrusted(), let el = AX.window(pid: pid, id: window) else { return }
    AXUIElementSetAttributeValue(el, kAXMainAttribute as CFString, kCFBooleanTrue)
    _ = AXUIElementPerformAction(el, kAXRaiseAction as CFString)
  }

  func pause(_ seconds: TimeInterval) { Thread.sleep(forTimeInterval: seconds) }
  func now() -> Date { Date() }
}

enum Browsers {
  /// The process of a browser that requests go to. More than one can run under one bundle id (a second copy, or one
  /// started with a profile folder of its own): the one that has run longest is taken, since it is not told which
  /// of them a caller means.
  static func running(bundle: String) -> NSRunningApplication? {
    NSRunningApplication.runningApplications(withBundleIdentifier: bundle)
      .filter { !$0.isTerminated && $0.activationPolicy == .regular }
      .min { a, b in
        let x = a.launchDate ?? .distantFuture, y = b.launchDate ?? .distantFuture
        return x != y ? x < y : a.processIdentifier < b.processIdentifier
      }
  }
}
