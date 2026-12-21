// Things the helper watches on its own: the screen lock, its grants, the user's input and the stop key (a listen-only
// session event tap; the Accessibility grant is enough for it), and the windows agents hold.
import AppKit
import ScreenCore

final class Session {
  static let shared = Session()
  private let lock = NSLock()
  private var screenLocked = false, asleep = false
  /// Another user is at the screen (Fast User Switching): it counts as locked, since nothing here can be checked.
  private var offConsole = false
  var onChange: (Bool) -> Void = { _ in }

  var locked: Bool { lock.withLock { Liveness.locked(screenLocked: screenLocked, asleep: asleep, offConsole: offConsole) } }

  func start() {
    let s = Liveness.session(CGSessionCopyCurrentDictionary() as? [String: Any])
    lock.withLock { screenLocked = s.screenLocked; offConsole = s.offConsole }
    let dnc = DistributedNotificationCenter.default()
    dnc.addObserver(forName: .init("com.apple.screenIsLocked"), object: nil, queue: .main) { [weak self] _ in self?.set(locked: true) }
    dnc.addObserver(forName: .init("com.apple.screenIsUnlocked"), object: nil, queue: .main) { [weak self] _ in self?.set(locked: false) }
    let nc = NSWorkspace.shared.notificationCenter
    nc.addObserver(forName: NSWorkspace.screensDidSleepNotification, object: nil, queue: .main) { [weak self] _ in self?.set(asleep: true) }
    nc.addObserver(forName: NSWorkspace.screensDidWakeNotification, object: nil, queue: .main) { [weak self] _ in self?.set(asleep: false) }
    nc.addObserver(forName: NSWorkspace.sessionDidResignActiveNotification, object: nil, queue: .main) { [weak self] _ in self?.set(offConsole: true) }
    nc.addObserver(forName: NSWorkspace.sessionDidBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in self?.set(offConsole: false) }
  }
  private func set(locked l: Bool? = nil, asleep s: Bool? = nil, offConsole o: Bool? = nil) {
    let (before, after) = lock.withLock { () -> (Bool, Bool) in
      let b = screenLocked || asleep || offConsole
      if let l { screenLocked = l }
      if let s { asleep = s }
      if let o { offConsole = o }
      return (b, screenLocked || asleep || offConsole)
    }
    if before != after { onChange(after) }
  }
}

final class InputTap {
  private var port: CFMachPort?
  /// Whether the tap is installed, readable from any thread without touching the main one: hello must never wait on it.
  private let runningLock = NSLock()
  private var _running = false
  private let queue = DispatchQueue(label: "clara-screen.tap")
  private var lastMove = Date.distantPast
  var foregroundHeld: () -> Bool = { false }
  var anyLease: () -> Bool = { false }
  var onStopKey: () -> Void = {}
  /// User input that could bring an app forward, leased window or not (TapClassifier.couldSwitchApps), for telling
  /// whether an app coming forward was a user choice.
  var onSwitchInput: (_ at: Date, _ click: Bool) -> Void = { _, _ in }
  /// A plain Return or Enter of the user's (TapClassifier.couldOpen): it may open what is selected.
  var onOpenInput: (_ at: Date) -> Void = { _ in }
  /// The app a noted click landed in, once the window lookup is done.
  var onSwitchPlaced: (_ at: Date, _ pid: pid_t?) -> Void = { _, _ in }
  var onUser: (_ window: UInt32?, _ pid: pid_t?, _ kind: String) -> Void = { _, _, _ in }
  /// Report each click and key immediately, even while its window is still unknown.
  var onActivity: (_ at: Date) -> Void = { _ in }
  /// Whether a point is on the helper's own foreground prompt: a click on Allow or Deny is a response
  /// to the prompt and should not count as input in the window below.
  var onOwnControls: (_ at: CGPoint) -> Bool = { _ in false }
  /// Every click, key, scroll and pointer move of the person's, at once and with or without a lease: a menu that
  /// an act opened is closed at the first three, and looked at again at a move. It runs on the tap's thread, so
  /// whoever listens only notes it and works elsewhere.
  var onInput: (_ kind: String) -> Void = { _ in }
  /// Where the person clicked or scrolled, for the notes on screen. On the tap's thread: it must only note it.
  var onPointer: (_ kind: String, _ at: CGPoint) -> Void = { _, _ in }
  private var lastActivity = Date.distantPast
  var running: Bool { runningLock.withLock { _running } }

  func start() -> Bool {
    var mask: CGEventMask = 0
    for t: CGEventType in [.leftMouseDown, .rightMouseDown, .otherMouseDown, .scrollWheel, .keyDown, .mouseMoved, .leftMouseDragged, .rightMouseDragged] {
      mask |= 1 << t.rawValue
    }
    for t in TapClassifier.gestureTypes { mask |= 1 << CGEventMask(t) }
    let me = Unmanaged.passUnretained(self).toOpaque()
    port = CGEvent.tapCreate(tap: .cgSessionEventTap, place: .headInsertEventTap, options: .listenOnly, eventsOfInterest: mask, callback: { _, type, e, me in
      let tap = Unmanaged<InputTap>.fromOpaque(me!).takeUnretainedValue()
      tap.handle(type, e)
      return Unmanaged.passUnretained(e)
    }, userInfo: me)
    guard let port else { return false }
    CFRunLoopAddSource(CFRunLoopGetMain(), CFMachPortCreateRunLoopSource(nil, port, 0), .commonModes)
    CGEvent.tapEnable(tap: port, enable: true)
    runningLock.withLock { _running = true }
    return true
  }

  /// The character a key event carries, as the system put it there under the keyboard layout in use.
  static func character(of e: CGEvent) -> String? {
    let room = 4
    var length = 0
    var units = [UniChar](repeating: 0, count: room)
    e.keyboardGetUnicodeString(maxStringLength: room, actualStringLength: &length, unicodeString: &units)
    return length > 0 ? String(utf16CodeUnits: units, count: min(length, room)) : nil
  }

  /// What the tap does with one event. Only the tap's own callback calls it, and a test that hands it an event it
  /// made itself.
  func handle(_ type: CGEventType, _ e: CGEvent) {
    if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
      if let port { CGEvent.tapEnable(tap: port, enable: true) }
      return
    }
    if TapClassifier.gestureTypes.contains(type.rawValue) { onSwitchInput(Date(), false); return }
    let src = TapClassifier.classify(userData: e.getIntegerValueField(.eventSourceUserData), sourceState: e.getIntegerValueField(.eventSourceStateID))
    guard src == .user, let kind = TapClassifier.kind(type) else { return }
    if type == .keyDown, Keys.isStopKey(keyCode: e.getIntegerValueField(.keyboardEventKeycode), flags: e.flags) {
      onStopKey(); return
    }
    // Their own Copy or Cut, by its key. When the last one came is the one thing about a key of theirs that is kept,
    // and in memory only: a clipboard copy asks it, to tell their copy from the one it sent (Clipboard.copy).
    if TapClassifier.copiesOrCuts(type, flags: e.flags, character: { Self.character(of: e) }) { Clipboard.sawTheirCopyKey() }
    let seen = Date()
    if kind == "click" || kind == "key" || seen.timeIntervalSince(lastActivity) > 0.5 {
      lastActivity = seen
      onActivity(seen)
    }
    if type != .keyDown, onOwnControls(e.location) { return }
    onInput(kind)
    if kind == "click" || kind == "scroll" { onPointer(kind, e.location) }
    if TapClassifier.couldSwitchApps(type, flags: e.flags) {
      let now = Date()
      onSwitchInput(now, type != .keyDown)
      if type != .keyDown { let at = e.location; queue.async { [self] in
        let t = Date(), pid = Windows.clickedPid(at: at)
        if Date().timeIntervalSince(t) > 0.3 { log("tap: hit test took \(Int(Date().timeIntervalSince(t) * 1000)) ms") }
        onSwitchPlaced(now, pid)
      } }
    } else if TapClassifier.couldOpen(type, keyCode: e.getIntegerValueField(.keyboardEventKeycode), flags: e.flags) {
      onOpenInput(Date())
    }
    // With nothing leased, the user's input concerns nobody: skip the window lookups (and their main-thread AX calls).
    guard anyLease() else { return }
    if kind == "move" {
      // Pointer moves matter only while an agent holds the foreground and the real pointer.
      guard foregroundHeld(), Date().timeIntervalSince(lastMove) > 0.2 else { return }
      lastMove = Date()
    }
    let loc = e.location
    // Work out the window off the tap's thread so the tap never times out.
    queue.async { [self] in
      if type == .keyDown {
        let pid = Focus.focusedPid()
        var wid: UInt32?
        if let pid, let fw = AX.attr(AX.app(pid), kAXFocusedWindowAttribute), CFGetTypeID(fw) == AXUIElementGetTypeID() {
          wid = AX.windowID(fw as! AXUIElement)
        }
        onUser(wid, pid, kind)
      } else {
        let w = Windows.top(at: loc)
        onUser(w?.id, w?.pid, kind)
      }
    }
  }
}
