import CoreGraphics
import XCTest
@testable import ScreenCore

/// A Mac in memory: windows, elements, focus, and a log of what the runner did.
final class FakeMac: Platform {
  typealias Element = String
  var windows: [UInt32: WindowInfo] = [:]
  var nodes: [String: NodeInfo] = [:]
  var front: Int32 = 100                      // The user's app
  var hidden: Set<String> = ["com.1password.1password"]
  var locked = false
  var stealFocusOnFocus = false               // Safari's web field
  var axResult: AXOutcome = .ok
  var probes: [[UInt8]] = []                  // effect probes returned in order
  var candidates: [(element: String, info: NodeInfo, selectable: Bool, focusable: Bool, window: UInt32?)] = []
  var values: [String: String] = [:]
  var log: [String] = []
  var posted: [InputEvent] = []
  /// Whether input has reached this Mac since a test last cleared the flag: a key, a pointer event that presses, drags
  /// or scrolls, a menu command or a paste that was pressed, a row that was asked to select itself, or an
  /// accessibility action or write that was not refused outright. Not a focus, a raise, a caret move or a pointer
  /// that only moved. `sentChecked` holds an act's answer to it.
  ///
  /// It is kept by thread. An act sends on the thread it was called on, so of two acts that run at once, one waiting
  /// for the app the other is in, each is held to its own input and not to the other's.
  var inputSeen: Bool {
    get { Thread.current.threadDictionary[FakeMac.inputSeenKey] as? Bool ?? false }
    set { Thread.current.threadDictionary[FakeMac.inputSeenKey] = newValue }
  }
  private static let inputSeenKey = "FakeMac.inputSeen"
  private func input(_ r: AXOutcome) -> AXOutcome {
    if r.sentNothing { return r }
    if !r.isDenied { inputSeen = true }
    return r
  }
  var onPost: ((InputEvent) -> Void)?
  var pointerAt = CGPoint(x: 1, y: 1)

  func window(_ id: UInt32) -> WindowInfo? { windows[id] }
  func topWindow(at p: CGPoint) -> WindowInfo? { windows.values.first { $0.frame.contains(p) && $0.bundle != "com.example.target" } ?? windows.values.first { $0.frame.contains(p) } }
  var inFront: Set<UInt32> = []              // other apps' windows over the target
  var behindIt: Set<UInt32> = []
  var raiseOnPost = false                     // AppKit ordering the window front on a background click
  func overlapping(_ w: WindowInfo, behind: Bool) -> Set<UInt32> { behind ? behindIt : inFront }
  var panelIgnores: (() -> Bool)?            // an Open panel that takes no notice of what is selected in it
  func openPanelIgnores(_ e: String) -> Bool { panelIgnores?() ?? false }
  func isLocked() -> Bool { locked }
  var chrome: Set<UInt32> = []               // on-screen windows above the app layer
  var chromeReads = 0
  var dialogs: [String] = []                 // open over the target, in its tree
  func openDialog(over w: WindowInfo, skip: @escaping (String, NodeInfo) -> Bool) -> (element: String, info: NodeInfo)? {
    log.append("dialogs?")
    for d in dialogs { if let info = nodes[d], !skip(d, info) { return (d, info) } }
    return nil
  }
  func chromeWindows() -> Set<UInt32> { chromeReads += 1; return chrome }
  func isHidden(bundle: String) -> Bool { hidden.contains(bundle) }
  func info(_ e: String) -> NodeInfo? { nodes[e] }
  var liveReadOverride: [String: ElementRead] = [:]
  func liveInfo(_ e: String) -> ElementRead {
    if let r = liveReadOverride[e] { return r }
    return nodes[e].map(ElementRead.ok) ?? .gone
  }
  var onPerform: ((String) -> Void)?
  /// Per-action results, over `axResult`.
  var performResults: [String: AXOutcome] = [:]
  var menuCancelCloses = true
  /// How long each accessibility action was given to return, in seconds, by its line in the log.
  var performLimits: [String: TimeInterval] = [:]
  func perform(_ e: String, action: String, timeout: TimeInterval) -> AXOutcome {
    log.append("perform \(e) \(action)"); performLimits["perform \(e) \(action)"] = timeout; onPerform?(e)
    let r = performResults[action] ?? axResult
    if r == .ok, action == "AXPress" { onPress?(e) }
    if r == .ok, action == "AXCancel", (openMenuElement == e && menuCancelCloses) || parents[e] == openMenuElement { openMenuElement = nil }
    return input(r, .action(action))
  }
  var onPress: ((String) -> Void)?
  var setResult: AXOutcome = .ok
  var ignoreSetValue = false
  var insertResult: AXOutcome = .ok
  func setValue(_ e: String, _ s: String) -> AXOutcome {
    log.append("set \(e) \(s)")
    if setResult == .ok && !ignoreSetValue { values[e] = storesNewlines ? Runner<FakeMac>.normalizeLineEnds(s) : s }
    return input(setResult, .write)
  }
  /// What a control holds after the first kind of value is written to it, where that is not the value: "" for a
  /// web number input, which a number empties. Such a control takes the other kind as written, unless
  /// `otherKindLeaves` says what that leaves instead.
  var firstKindLeaves: [String: String] = [:]
  var otherKindLeaves: [String: String] = [:]
  /// Where an accepted value write lands instead of in its element: a WebKit page's focused field, or nil for nowhere.
  var writesLandIn: ((String) -> String?)?
  func setValue(_ e: String, _ s: String, otherKind: Bool) -> AXOutcome {
    if let left = firstKindLeaves[e] {
      log.append("\(otherKind ? "set-other" : "set") \(e) \(s)")
      values[e] = otherKind ? (otherKindLeaves[e] ?? s) : left
      return input(.ok, .write)
    }
    if otherKind {
      log.append("set-other \(e) \(s)")
      guard ValueCoercion.numberRoles.contains(nodes[e]?.role ?? "") else { return .unsupported("one kind of value") }
      if setResult == .ok && !ignoreSetValue { values[e] = s }
      return input(setResult, .write)
    }
    if let landing = writesLandIn {
      log.append("set \(e) \(s)")
      if setResult == .ok, let there = landing(e) { values[there] = s }
      return input(setResult, .write)
    }
    return setValue(e, s)
  }
  /// Whether a field reports its whole text selected; nil is a field that does not say. A test can answer for it.
  /// Without that, every field reports what the last Select All left: the whole of its text from a Select All (the
  /// menu item, or the key) until a key goes into the text or the caret is put at its end. A field whose own
  /// selection was written whole (selectWholeText) reports it too, and no other field does.
  var selectionCovered: ((String) -> Bool?)?
  var allSelected = false
  func selectionCovers(_ e: String) -> Bool? { log.append("selection? \(e)"); return selectionCovered.map { $0(e) } ?? (allSelected || wholeSelected.contains(e)) }
  /// Writing the whole of a field's text as its selection: what the app answers (refused unless a test allows it),
  /// and anything the test does with it. A field that takes the write holds that selection until a key goes into a
  /// text, a paste is pressed or its caret is put at the end.
  var onSelectWhole: ((String) -> Bool)?
  var wholeSelected: Set<String> = []
  func selectWholeText(_ e: String) -> Bool {
    log.append("select-whole \(e)")
    let took = onSelectWhole?(e) ?? false
    if took { wholeSelected.insert(e); saw(.selection) }
    return took
  }
  func insertText(_ e: String, _ s: String) -> AXOutcome {
    log.append("insert \(e) \(s)"); if insertResult == .ok { values[e, default: ""] += s }; return input(insertResult, .write)
  }
  /// Attribute writes: a result per attribute name (default ok), and whether the app takes an ok write.
  var attrResults: [String: AXOutcome] = [:]
  var elementAttrResults: [String: AXOutcome] = [:]
  var ignoredAttrs: Set<String> = []
  func setAttribute(_ e: String, _ name: String, _ v: AXAttrValue) -> AXOutcome {
    log.append("attr \(e) \(name)=\(v)")
    let r = elementAttrResults[e] ?? attrResults[name] ?? .ok
    // An uncertain write that landed anyway is modelled by `landsWhenUncertain`.
    if r == .ok || (landsWhenUncertain && { if case .failed = r { return true }; return false }()), !ignoredAttrs.contains(name) {
      var s = states[e] ?? AXState()
      switch (name, v) {
      case ("AXValue", .int(let i)): values[e] = String(i)
      case ("AXValue", .string(let t)): values[e] = t
      case ("AXSelected", .bool(let b)): s.selected = b
      case ("AXDisclosing", .bool(let b)), ("AXExpanded", .bool(let b)): s.expanded = b
      default: break
      }
      states[e] = s
    }
    return input(r, name == "AXValue" ? .write : .attribute)
  }
  var landsWhenUncertain = false
  var headers: [String: ColumnHeaderState<String>] = [:]
  var onHeaderRead: (() -> Void)?
  func columnHeader(_ e: String) -> ColumnHeaderState<String>? { onHeaderRead?(); return headers[e] }
  var states: [String: AXState] = [:]
  /// Elements whose state comes back without a value, as when that one read fails.
  var stateOmitsValue: Set<String> = []
  /// Elements whose state the app does not answer for, though the element is there.
  var unreadableStates: Set<String> = []
  func state(_ e: String) -> AXState? {
    guard let n = nodes[e] else { return nil }
    if unreadableStates.contains(e) { return nil }
    var s = states[e] ?? AXState()
    s.secure = n.secure
    s.value = n.secure || stateOmitsValue.contains(e) ? nil : (values[e] ?? n.value)
    return s
  }
  var parents: [String: String] = [:]
  func parent(_ e: String) -> String? { parents[e] }
  func children(_ e: String) -> [String] { parents.filter { $0.value == e }.map(\.key).sorted() }
  /// How often each element was glanced at. A look over a whole page glances at the page once.
  var glanced: [String: Int] = [:]
  func glance(_ e: String) -> (role: String, name: String, children: [String])? {
    glanced[e, default: 0] += 1
    guard let i = info(e) else { return nil }
    return (i.role, i.label.isEmpty && i.role == "AXStaticText" ? i.value ?? "" : i.label, children(e))
  }
  /// What a control names as its own elsewhere in the tree: a combo box's list (aria-controls).
  var linked: [String: [String]] = [:]
  func linkedElements(_ e: String) -> [String] { linked[e] ?? [] }
  /// The lists that say whether they keep several choices at once, and what they say.
  var several: [String: Bool] = [:]
  func keepsSeveralChoices(_ e: String) -> Bool? { several[e] }
  var selectChildResult: AXOutcome = .ok
  func selectChild(_ child: String, in parent: String) -> AXOutcome {
    log.append("select-child \(child) in \(parent)")
    if selectChildResult == .ok { states[child, default: AXState()].selected = true }
    return input(selectChildResult, .selection)
  }
  var openMenuElement: String?
  /// Called each time the open menu is asked for, before the answer: a test opens one from here that no act opened.
  var onMenuAsked: (() -> Void)?
  func openMenu(window: WindowInfo) -> String? { log.append("open-menu?"); onMenuAsked?(); return openMenuElement }
  var onFocus: ((String) -> Void)?
  /// Elements that refuse an AXFocused write, as custom editors and some web inputs do.
  var refusesFocus: Set<String> = []
  /// Elements that take the keyboard on an AXFocused write: the app names them as its focus from then on. Any other
  /// element answers the write with ok and leaves the keyboard where it was, unless a test's onFocus moves it.
  var takesFocus: Set<String> = []
  func setFocused(_ e: String) -> Bool {
    log.append("focus \(e)")
    if refusesFocus.contains(e) { return false }
    if takesFocus.contains(e) { focused = e }
    onFocus?(e); if stealFocusOnFocus { front = 200 }; return true
  }
  func setSelected(_ e: String) -> Bool { log.append("select \(e)"); saw(.selection); return true }
  func value(_ e: String) -> String? { nodes[e]?.secure == true ? nil : values[e] }
  /// The text selected in a field. A field the test says nothing about cannot be read, as before this was asked.
  var selections: [String: String] = [:]
  func selectedText(_ e: String) -> String? { nodes[e]?.secure == true ? nil : selections[e] }
  /// Moving the caret to the end of a field's text: what the app answers to the write (refused unless a test allows
  /// it), and anything the test does with it.
  var onCaretToEnd: ((String) -> Bool)?
  var caretsAtEnd: Set<String> = []
  func caretToEnd(_ e: String) -> Bool {
    log.append("caret-to-end \(e)")
    let took = onCaretToEnd?(e) ?? false
    if took { allSelected = false; wholeSelected.remove(e); caretsAtEnd.insert(e) }
    return took
  }
  /// Whether a field reports its caret at the end of its text. A test can answer for it, as for an app that shows
  /// the caret a moment after the write. Without that, a field that took the write reports it there at once.
  var caretShown: ((String) -> Bool)?
  func caretAtEnd(_ e: String) -> Bool { log.append("caret? \(e)"); return caretShown.map { $0(e) } ?? caretsAtEnd.contains(e) }
  func pickCandidates(pid: Int32, at global: CGPoint) -> [(element: String, info: NodeInfo, selectable: Bool, focusable: Bool, window: UInt32?)] { candidates }
  var policyHitOverride: ((WindowInfo, CGPoint) -> (element: String, labels: [String])?)?
  func policyHit(_ w: WindowInfo, at point: CGPoint) -> (element: String, labels: [String])? {
    if let policyHitOverride { return policyHitOverride(w, point) }
    guard let hit = pickCandidates(pid: w.pid, at: point).first(where: { $0.window == w.id }) else { return nil }
    return (hit.element, hit.info.secure ? [] : [AXTree.displayLabel(hit.info)])
  }
  func post(_ e: InputEvent, pid: Int32, window: WindowInfo, foreground: Bool) {
    posted.append(e); log.append(foreground ? "fg-event" : "event")
    if case .mouse(.move, _, _, _, _, _) = e {} else { saw(.event(e)) }   // a move with no button held presses nothing
    if case .key(let k) = e, k.down { allSelected = k.flags.contains(.maskCommand) ? (k.keyCode == 0 || allSelected) : false }
    onPost?(e)
    // After the test's own look at the key: a key that goes into a text ends a selection written to a field.
    if case .key(let k) = e, k.down, !k.flags.contains(.maskCommand) { wholeSelected = [] }
    if raiseOnPost { behindIt.formUnion(inFront); inFront = [] }
  }
  var owners: [String: Int32] = [:]
  func elementPid(_ e: String) -> Int32? { owners[e] }
  var apps: [Int32: (app: String, bundle: String)] = [:]
  func appIdentity(pid: Int32) -> (app: String, bundle: String)? { apps[pid] }
  /// The app in front cannot be read (a look that is not answered).
  var frontUnread = false
  /// What the real platform does on the main thread: it asks there which app is in front and which has the
  /// keyboard, brings an app forward, moves the agent's cursor and asks the person about the foreground. A call
  /// from another thread waits for the main thread. The stop key and the person's Stop on an agent are handled on
  /// the main thread too, and take locks there (`StopLock`). So a call that waits for the main thread while its
  /// caller holds one of those locks can wait for ever, and the stop with it. The fake refuses such a call: a
  /// change that makes one fails every test that reaches it. A test that stands in for the main thread hears of
  /// each of these calls here (`PointerStopTests`).
  var onMainThread: (() -> Void)?
  /// What the fake does with a call it refuses: it fails the test. The test of the rule itself counts them.
  var refuses: (String) -> Void = { XCTFail($0) }
  private func mainThread(_ call: String) {
    if StopLock.heldHere {
      refuses("\(call) waits for the main thread, and its caller holds a lock that a stop takes there (StopLock): a stop that came now would wait for ever, and the helper with it")
    }
    onMainThread?()
  }
  func focusedPid() -> Int32? { mainThread("focusedPid"); return frontUnread ? nil : front }
  var frontToBack: [UInt32] = []
  func frontmostWindow(pid: Int32) -> UInt32? {
    frontToBack.compactMap { windows[$0] }.first { $0.pid == pid && $0.onscreen && !$0.minimized }?.id
  }
  var keyWindow: UInt32? = 7
  var ownsFocused = false
  func focusedWindow(pid: Int32) -> UInt32? { keyWindow }
  func ownsFocusedWindow(_ w: WindowInfo) -> Bool { keyWindow == w.id || ownsFocused }
  /// What the app says about its focus by window when it names no focused window; nil is an app that cannot be read.
  var keyFocusReply: KeyFocus?
  func keyFocus(pid: Int32) -> KeyFocus { keyFocusReply ?? .unreadable }
  var raiseTakesKey = true
  var activateWorks = true                    // false: the app never comes forward
  func activate(pid: Int32) -> Bool { mainThread("activate"); log.append("activate \(pid)"); if activateWorks { front = pid }; return activateWorks }
  func raise(window: WindowInfo) -> Bool {
    log.append("raise \(window.id)")
    if raiseTakesKey { keyWindow = window.id }
    return true
  }
  func pointer() -> CGPoint { pointerAt }
  func warp(_ p: CGPoint) { log.append("warp"); pointerAt = p }
  /// What the window looks like once `probes` has run out: the same capture every time until a test changes it.
  var picture: (thumb: [UInt8], region: [UInt8])?
  var captures = 0
  /// The window-local point each capture was taken around.
  var capturedAround: [CGPoint] = []
  func effectProbe(window: WindowInfo, around local: CGPoint) -> (thumb: [UInt8], region: [UInt8])? {
    captures += 1
    capturedAround.append(local)
    guard !probes.isEmpty else { return picture }
    let p = probes.removeFirst(); return (p, p)
  }
  var glides: [CGPoint?] = []
  var cursorInterruptions: [Bool] = []
  /// Time passing beside the pauses, for a test that steps a clock: the cursor's travel takes `glideTakes` seconds.
  var elapse: ((Double) -> Void)?
  var glideTakes = 0.0
  func glide(agent: Agent, window: WindowInfo, to global: CGPoint?, label: String) { mainThread("glide"); glides.append(global); log.append("glide \(agent.name): \(label)"); elapse?(glideTakes) }
  func finishCursor(agent: Agent, interrupted: Bool) { cursorInterruptions.append(interrupted) }
  var onPause: (() -> Void)?
  /// Every pause in order, by its length in seconds: what was waited for, and how long. Kept under a lock: a test
  /// that leaves the runner's late-focus watch running has that watch pause on a thread of its own.
  var paused: [Double] { pauseLock.withLock { pauses } }
  var elapsedPause: Double { pauseLock.withLock { pausedSeconds } }
  private var pausedSeconds: Double = 0
  private var pauses: [Double] = []
  private let pauseLock = NSLock()
  func pause(_ seconds: Double) { pauseLock.withLock { pauses.append(seconds); pausedSeconds += seconds }; onPause?() }
  /// Menu items by key equivalent; a hit is logged and its path returned.
  var menu: [(MenuShortcut, String)] = []
  var unpressedMenu: FakeAX?
  /// A menu bar that a test searches through a source of its own, such as one whose app leaves reads unanswered.
  var searchedMenu: ((Keys.Combo) -> MenuEquivalent)?
  var menuReads = 0, menuPresses = 0
  /// What happens while the menu bar is read for a lookup, before the lookup answers: a slow bar gives the person
  /// time to stop screen control or to type, and the app time to move its keyboard to another window.
  var onMenuLookup: (() -> Void)?
  func menuEquivalent(pid: Int32, combo: Keys.Combo) -> MenuEquivalent {
    menuReads += 1
    onMenuLookup?()
    if let hit = menu.first(where: { $0.0.matches(combo) }) { return .item(path: hit.1, disabled: false) }
    if let searchedMenu { return searchedMenu(combo) }
    return unpressedMenu.map { ShortcutInventory($0).match(root: "bar", combo: combo) } ?? .unlisted
  }
  /// The first item of an app's menu bar: of the element "bar", when a test has built a menu bar under that name.
  /// Its items come in the order of their names, as `children` gives them. `noMenuBar` is an app that names no menu
  /// bar, `silentBar` one that did not answer when it was asked, and `firstItemAsked` lists the elements whose app
  /// was asked.
  var noMenuBar = false
  var silentBar = false
  var firstItemAsked: [String] = []
  func firstMenuBarItem(appOf item: String) -> (item: String?, answered: Bool) {
    firstItemAsked.append(item)
    if silentBar { return (nil, false) }
    return (!noMenuBar && nodes["bar"]?.role == "AXMenuBar" ? children("bar").first : nil, true)
  }
  var replacementMenuPath: String?
  func triggerMenuShortcut(pid: Int32, combo: Keys.Combo, matching path: String, before press: () throws -> Void) throws -> String? {
    guard (replacementMenuPath ?? menu.first(where: { $0.0.matches(combo) })?.1) == path else { return nil }
    return try triggerMenuShortcut(pid: pid, combo: combo, before: press)
  }
  /// What a pressed menu item does besides being logged: a test can move the focus with it.
  var onMenuPress: ((String) -> Void)?
  /// What happens while a press searches the menu bar for its item, before the item is pressed.
  var onMenuSearch: (() -> Void)?
  func triggerMenuShortcut(pid: Int32, combo: Keys.Combo, before press: () throws -> Void) throws -> String? {
    menuPresses += 1
    onMenuSearch?()
    guard let hit = menu.first(where: { $0.0.matches(combo) }) else { return nil }
    try press()
    log.append("menu \(hit.1)")
    if hit.1.hasSuffix("Select All") { allSelected = true }
    onMenuPress?(hit.1)
    saw(.menu(hit.1))
    return hit.1
  }
  /// Whether the app's focused element is a password field, asked after each Tab or Return too.
  var focusedSecure: () -> Bool = { false }
  func isFocusedSecure(pid: Int32) -> Bool { log.append("secure?"); return focusedSecure() }
  var webArea: Set<String> = []
  func isInsideWebArea(_ e: String) -> Bool { webArea.contains(e) }
  /// Each window an act asked for web content in, what that changes (a page that comes back into the tree), and
  /// whether the page was waited for.
  var webContentAsks: [UInt32] = []
  var onWebContent: ((WindowInfo) -> Void)?
  var webContentWaits = false
  func askForWebContent(in w: WindowInfo) -> Bool { webContentAsks.append(w.id); onWebContent?(w); return webContentWaits }
  /// Why the window's page is not in its tree, when it is not, and what each act that asked was told: the window,
  /// and whether its own ask had waited for the page.
  var pageMissing: WebContent.Missing?
  var missingPageAsks: [(window: UInt32, settling: Bool)] = []
  func missingPage(in w: WindowInfo, settling: Bool) -> WebContent.Missing? { missingPageAsks.append((w.id, settling)); return pageMissing }
  /// The attributes an element names as its own, whatever a read of their value answers.
  var listed: [String: Set<String>] = [:]
  func listsAttribute(_ e: String, _ attribute: String) -> Bool { listed[e]?.contains(attribute) == true }
  /// Elements the app does not answer for when it is asked what they are inside, and elements whose list of
  /// attribute names does not come. A read that failed is neither a yes nor a no.
  var walkUnread: Set<String> = []
  var listUnread: Set<String> = []
  func webAreaAbove(_ e: String) -> Bool? { walkUnread.contains(e) ? nil : isInsideWebArea(e) }
  func attributeListed(_ e: String, _ attribute: String) -> Bool? { listUnread.contains(e) ? nil : listsAttribute(e, attribute) }
  var onPaste: ((String) -> String?)?
  /// What happens while a paste searches the menu bar for Edit > Paste, with its text on the pasteboard, and how
  /// many pastes were held after that and put the pasteboard back with nothing pressed.
  var onPasteSearch: (() -> Void)?
  var pastesPutBack = 0
  func pasteText(_ text: String, pid: Int32, before press: () throws -> Void) throws -> String? {
    log.append("paste \(text)")
    onPasteSearch?()
    // An app with no Paste to press (no `onPaste`) is not asked: there is nothing to hold.
    if onPaste != nil {
      do { try press() } catch { pastesPutBack += 1; throw error }
    }
    let pressed = onPaste?(text)
    if pressed != nil { allSelected = false; wholeSelected = []; saw(.paste) }
    return pressed
  }
  /// What a paste says became of the pasteboard afterwards, pressed or held; a test that sets none hears nothing.
  var pasteRestoration: String?
  func pasteText(_ text: String, pid: Int32, restoration: (String) -> Void, before press: () throws -> Void) throws -> String? {
    defer { if let pasteRestoration { restoration(pasteRestoration) } }
    return try pasteText(text, pid: pid, before: press)
  }
  /// The text a paste has on the pasteboard, from its staging until the pasteboard is put back: what an app that
  /// reads the pasteboard in that time pastes. An app that reads it later pastes what was on it before.
  private(set) var stagedText: String?
  /// Whether the app has answered the press of a paste, asked whenever the act asks. A busy app has not, and may
  /// take the press later.
  var pasteAnswered: () -> Bool = { true }
  /// The paste as an act makes it: after a press the act looks at its field (`landed`), and only then is the
  /// pasteboard put back and its restoration reported.
  func pasteText(_ text: String, pid: Int32, restoration: (String) -> Void, before press: () throws -> Void,
                 landed: (_ answered: () -> Bool) -> Bool) throws -> String? {
    defer { if let pasteRestoration { restoration(pasteRestoration) } }
    stagedText = text
    defer { stagedText = nil }
    let path = try pasteText(text, pid: pid, before: press)
    if path != nil { _ = landed(pasteAnswered) }
    return path
  }
  /// Whole-text replacement through AXSelectedTextRange and AXSelectedText; refused unless a test allows it.
  var selectionResult: AXOutcome = .unsupported("no selection write")
  /// Fields that store line ends as \n, as many text views do.
  var storesNewlines = false
  /// The field answers a selection write with ok and keeps what it held, as a WebKit page's field does.
  var ignoresSelectionWrite = false
  func replaceTextViaSelection(_ e: String, _ s: String) -> AXOutcome {
    log.append("replace-selection \(e) \(s)")
    if selectionResult == .ok, !ignoresSelectionWrite { values[e] = storesNewlines ? Runner<FakeMac>.normalizeLineEnds(s) : s }
    return input(selectionResult, .write)
  }
  /// The window each element says it is in; absent means it cannot say.
  var elementWindows: [String: UInt32] = [:]
  func elementWindowID(_ e: String) -> UInt32? { elementWindows[e] }
  /// A sheet's element answers to two windows: its own and the one it is attached to.
  var elementWindowSets: [String: Set<UInt32>] = [:]
  var sheetHostID: UInt32?
  var sheetHostReads = 0
  var popoverHosts: [UInt32: UInt32] = [:]
  func popoverHost(_ w: WindowInfo) -> UInt32? { popoverHosts[w.id] }
  func sheetHost(_ e: String) -> UInt32? { sheetHostReads += 1; return sheetHostID }
  var attachedDialogs: [String: Set<UInt32>] = [:]
  var attachedDialogReads = 0
  func attachedDialogIn(_ e: String, host w: WindowInfo) -> Bool {
    attachedDialogReads += 1
    return attachedDialogs[e]?.contains(w.id) == true
  }
  func elementWindowIDs(_ e: String) -> Set<UInt32> { elementWindowSets[e] ?? elementWindows[e].map { [$0] } ?? [] }
  /// The app's focused element; nil when it cannot be read.
  var focused: String?
  /// The app does not answer when asked for its focused element (a busy app, a timeout): every such read fails.
  var focusUnread = false
  /// What has happened in the app by the time it is asked what has its keyboard: a write that shows late, for one.
  var onFocusLook: (() -> Void)?
  func focusedElement(pid: Int32) -> String? { focusUnread ? nil : focused }
  func focusReading(pid: Int32) -> FocusReading<String> { onFocusLook?(); return focusUnread ? .unread : focused.map(FocusReading.named) ?? .nothing }
  /// What an element says is its own although it is not inside it: a combo box's active option, the list that holds it.
  var owned: [String: [String]] = [:]
  func ownedElements(_ e: String) -> [String] { owned[e] ?? [] }
  /// What a table, an outline or a list names as selected (its selected rows, cells or children), beside what an
  /// element says of itself in `states`. And elements or containers whose selection the app does not answer for.
  var listsSelected: [String: [String]] = [:]
  var selectionUnread: Set<String> = []
  func selectionReading(of e: String, in container: String) -> SelectionReading {
    log.append("selected? \(e) in \(container)")
    if selectionUnread.contains(e) || selectionUnread.contains(container) { return .unread }
    return states[e]?.selected == true || listsSelected[container]?.contains(e) == true ? .selected : .notSelected
  }
  /// The same app's windows (and Open panels) in front of the target, as the window server has them now.
  var blockerList: [Blocker] = []
  /// How long that read takes, for a test that steps a clock (`elapse`).
  var blockersTake = 0.0
  func blockers(_ w: WindowInfo) -> [Blocker] { log.append("blockers?"); elapse?(blockersTake); return blockerList }
  /// The process owning keyboard focus; the front app unless a test says otherwise (an Open panel's service).
  var keyboardPid: Int32?
  func keyboardFocusPid() -> Int32? { mainThread("keyboardFocusPid"); return keyboardPid ?? front }
  /// The user's answer at the foreground prompt, and every prompt and completion note shown.
  var foregroundAnswer: ForegroundDecision = .allowOnce
  var prompts: [(agent: String, reason: String?, timeout: TimeInterval)] = []
  var onPrompt: (() -> Void)?
  func requestForegroundApproval(agent: Agent, reason: String?, timeout: TimeInterval) -> ForegroundDecision {
    mainThread("requestForegroundApproval")
    prompts.append((agent.name, reason, timeout)); log.append("prompt \(agent.name)"); onPrompt?()
    return foregroundAnswer
  }
  var doneNotes: [(agent: String, reason: String?)] = []
  func notifyForegroundDone(agent: Agent, reason: String?) { doneNotes.append((agent.name, reason)); log.append("done-note \(agent.name)") }
  /// The Mac's own shortcuts as its list gives them: a Mac with its usual ones switched on, unless a test says
  /// otherwise. Nil is a list that could not be read. `shortcutReads` counts how often the list was read.
  var shortcutList: [SystemShortcuts.Entry]? = usualShortcuts
  var shortcutReads = 0
  func systemShortcuts() -> [SystemShortcuts.Entry]? { shortcutReads += 1; return shortcutList }
  /// The process whose menu bar is on screen: the app in front, unless a test names another one. `barOwnerUnread`
  /// is a look that is not answered.
  var barOwner: Int32?
  var barOwnerUnread = false
  /// Called where the real platform asks the main thread which app's menu bar is on screen, and where it asks an
  /// app what it has under a point: a test does there what can come at that moment (a stop, a lock, a release).
  var onBarLook: (() -> Void)?
  func menuBarOwner() -> Int32? { onBarLook?(); return barOwnerUnread ? nil : barOwner ?? front }
  /// The first item of an app's menu bar, by the app's pid. An app has none until a test gives it one, as an app
  /// that names no menu bar has none. `barSilent` are the apps that do not answer for their bar, and `barAsked`
  /// lists the apps that were asked, in order.
  var barFirst: [Int32: String] = [:]
  var barSilent: Set<Int32> = []
  var barAsked: [Int32] = []
  func firstMenuBarItem(pid: Int32) -> (item: String?, answered: Bool) {
    barAsked.append(pid)
    return barSilent.contains(pid) ? (nil, false) : (barFirst[pid], true)
  }
  /// What an app has under a point, by the app's pid: nothing until a test says so. `hitSilent` are the apps that
  /// do not answer a hit test, and `hitTests` lists the ones that were made.
  var underPoint: [Int32: (CGPoint) -> String?] = [:]
  var hitSilent: Set<Int32> = []
  var hitTests: [(pid: Int32, at: CGPoint)] = []
  func element(at global: CGPoint, pid: Int32) -> (element: String?, answered: Bool) {
    onBarLook?()
    hitTests.append((pid, global))
    return hitSilent.contains(pid) ? (nil, false) : (underPoint[pid]?(global), true)
  }
}

extension FakeMac {
  /// `input`, with the kind of what went in noted where the app took it (FakeMac.inputs). What counts as taken is
  /// `input`'s to say, so it is asked: the flag is put down for the one answer and raised again after it.
  fileprivate func input(_ r: AXOutcome, _ kind: FakeInput) -> AXOutcome {
    let before = inputSeen
    inputSeen = false
    let answered = input(r)
    if inputSeen { noted(kind) }
    inputSeen = inputSeen || before
    return answered
  }
}

final class RunnerTests: XCTestCase {
  var mac: FakeMac!
  var leases: LeaseTable!
  var runner: Runner<FakeMac>!
  /// Why a front that an act took is left as it is, as the replies give it.
  typealias Left = Runner<FakeMac>.FrontLeft
  let t0 = Date(timeIntervalSince1970: 2_000_000)

  override func setUp() {
    mac = FakeMac()
    mac.windows[7] = WindowInfo(id: 7, pid: 200, bundle: "com.example.target", app: "Target", frame: CGRect(x: 100, y: 100, width: 600, height: 400))
    mac.nodes["ok"] = NodeInfo(role: "AXButton", label: "OK", actions: ["AXPress", "AXShowMenu"], frame: CGRect(x: 150, y: 150, width: 60, height: 30))
    mac.nodes["field"] = NodeInfo(role: "AXTextField", value: "", frame: CGRect(x: 150, y: 200, width: 200, height: 24))
    leases = LeaseTable()
    runner = Runner(platform: mac, leases: leases, refs: RefTable<String>())
    runner.now = { [unowned self] in self.t0 }
    runner.spawn = { _ in }   // late-focus watches run only in the tests that hold them
    try! leases.set(Lease(id: "L", agent: Agent(name: "clara", colour: "#0a0"), window: 7, expires: t0.addingTimeInterval(60)))
  }

  func act(_ op: ActOp, _ target: Target?, _ edit: (inout ActRequest) -> Void = { _ in }) throws -> JSON {
    var a = ActRequest(op: op, window: 7); a.lease = "L"; a.target = target; edit(&a)
    return try sentChecked(runner, mac, a)
  }
  func ref(_ e: String) -> Target {
    runner.refs.observe(7, size: mac.windows[7]!.frame.size)
    return .ref(runner.refs.ref(for: e, window: 7))
  }
  private func toolbarSearch() {
    mac.nodes["field"]!.subrole = "AXSearchField"
    mac.nodes["field"]!.actions = ["AXConfirm"]
    mac.nodes["group"] = NodeInfo(role: "AXGroup")
    mac.nodes["toolbar"] = NodeInfo(role: "AXToolbar")
    mac.parents = ["field": "group", "group": "toolbar"]
    mac.onFocus = { [unowned self] e in mac.states[e] = AXState(focused: true) }
  }

  func testToolbarSearchBeginsEditingBeforeWritingWithoutSubmitting() throws {
    toolbarSearch()
    let result = try act(.setValue, ref("field")) { $0.text = "find" }
    XCTAssertEqual(result["effect"] as? String, "changed")
    XCTAssertEqual(result["method_used"] as? String, "ax")
    XCTAssertEqual(mac.log.filter { $0.contains("field") }, ["focus field", "set field find"])
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertEqual(mac.front, 100)
    _ = try act(.setValue, ref("field")) { $0.text = ""; $0.method = .ax }
    XCTAssertEqual(mac.log.filter { $0 == "focus field" }.count, 1, "already editing")
  }

  func testToolbarSearchWillNotFocusAcrossWindowsOrWriteIntoAnInactiveEditor() {
    toolbarSearch()
    mac.nodes["field"]!.role = "AXSearchField"
    mac.keyWindow = 8
    XCTAssertEqual(code { try self.act(.setValue, self.ref("field")) { $0.text = "find" } }, .needsForeground)
    XCTAssertFalse(mac.log.contains("focus field"))
    mac.keyWindow = 7
    mac.onFocus = nil
    XCTAssertEqual(code { try self.act(.setValue, self.ref("field")) { $0.text = "find" } }, .failed)
    XCTAssertNil(mac.values["field"])
  }

  func testOrdinaryToolbarFieldsWebSearchAndSafariKeepDirectWrites() throws {
    toolbarSearch()
    mac.nodes["field"]!.subrole = ""
    _ = try act(.setValue, ref("field")) { $0.text = "ordinary" }
    mac.nodes["field"]!.subrole = "AXSearchField"
    mac.webArea = ["field"]
    _ = try act(.setValue, ref("field")) { $0.text = "web" }
    mac.webArea = []
    mac.windows[7]!.bundle = "com.apple.Safari"
    _ = try act(.setValue, ref("field")) { $0.text = "address" }
    XCTAssertFalse(mac.log.contains("focus field"))
    XCTAssertEqual(mac.values["field"], "address")
  }

  func testSidebarSearchFieldBeginsEditingBeforeWritingWithoutSubmitting() throws {
    // SwiftUI .searchable(placement: .sidebar) places AXSearchField inside AXSplitGroup, not AXToolbar.
    mac.nodes["field"]!.subrole = "AXSearchField"
    mac.nodes["field"]!.actions = ["AXConfirm"]
    mac.nodes["host1"] = NodeInfo(role: "AXGroup", subrole: "AXHostingView")
    mac.nodes["split"] = NodeInfo(role: "AXSplitGroup")
    mac.nodes["host2"] = NodeInfo(role: "AXGroup", subrole: "AXHostingView")
    mac.nodes["win"] = NodeInfo(role: "AXWindow")
    mac.parents = ["field": "host1", "host1": "split", "split": "host2", "host2": "win"]
    mac.onFocus = { [unowned self] e in mac.states[e] = AXState(focused: true) }

    let result = try act(.setValue, ref("field")) { $0.text = "abcd"; $0.method = .ax }
    XCTAssertEqual(result["effect"] as? String, "changed")
    XCTAssertEqual(result["method_used"] as? String, "ax")
    XCTAssertEqual(result["took_focus"] as? Bool, false)
    XCTAssertEqual(mac.log.filter { $0.contains("field") }, ["focus field", "set field abcd"])
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertEqual(mac.front, 100)

    // Clearing while already editing skips another focus write.
    _ = try act(.setValue, ref("field")) { $0.text = ""; $0.method = .ax }
    XCTAssertEqual(mac.log.filter { $0 == "focus field" }.count, 1, "already editing")

    // Non-key window refuses before focusing or writing.
    mac.states["field"] = AXState(focused: false)
    mac.keyWindow = 8
    mac.log = []
    XCTAssertEqual(code { try self.act(.setValue, self.ref("field")) { $0.text = "efgh"; $0.method = .ax } }, .needsForeground)
    XCTAssertFalse(mac.log.contains("focus field"))
    XCTAssertEqual(mac.values["field"], "")

    // A web search field keeps direct writes without focusing.
    mac.keyWindow = 7
    mac.webArea = ["field"]
    mac.log = []
    _ = try act(.setValue, ref("field")) { $0.text = "webq"; $0.method = .ax }
    XCTAssertFalse(mac.log.contains("focus field"))
    XCTAssertEqual(mac.values["field"], "webq")

    // An unreadable ancestor walk in the background refuses with front_unknown rather than guessing.
    mac.webArea = []
    mac.walkUnread = ["field"]
    mac.log = []
    let unread = try? { () throws -> ScreenError? in
      do { _ = try act(.setValue, ref("field")) { $0.text = "fail"; $0.method = .ax }; return nil }
      catch let e as ScreenError { return e }
    }()
    XCTAssertEqual(unread?.extra["reason"] as? String, "front_unknown")
    XCTAssertFalse(mac.log.contains("focus field"))
    XCTAssertEqual(mac.values["field"], "webq")
  }

  func code(_ f: () throws -> Any) -> ErrorCode? {
    do { _ = try f(); return nil } catch { return (error as? ScreenError)?.code }
  }

  func testPressingARefUsesAccessibilityAndShowsTheCursor() throws {
    let r = try act(.click, ref("ok"))
    XCTAssertEqual(r["method_used"] as? String, "ax")
    XCTAssertEqual(mac.log.first, "glide clara: clicking \"OK\" in Target")
    XCTAssertTrue(mac.log.contains("perform ok AXPress"))
    XCTAssertTrue(mac.posted.isEmpty, "no events, so nothing touches the pointer")
    XCTAssertEqual(r["took_focus"] as? Bool, false)
  }

  /// Safari draws its question whether a site may download inside the window: no window comes, and the press that
  /// raised it reads as any other that changed its button.
  func testAClickNamesTheDialogThatIsOpenOverItsWindowAfterwards() throws {
    mac.nodes["ask"] = NodeInfo(role: "AXGroup", subrole: "AXDialog", label: "Do you want to allow downloads on “harbour.example”?")
    mac.nodes["allow"] = NodeInfo(role: "AXButton", label: "Allow", actions: ["AXPress"], frame: mac.nodes["ok"]!.frame)
    mac.parents["allow"] = "ask"
    mac.onPress = { [unowned self] e in if e == "ok" { mac.dialogs = ["ask"] } }
    let raised = try act(.click, ref("ok"))
    let open = try XCTUnwrap(raised["open_dialog"] as? JSON)
    XCTAssertEqual(open["ref"] as? String, runner.refs.ref(for: "ask", window: 7))
    XCTAssertEqual(open["role"] as? String, AXTree.shortRole("AXGroup"))
    XCTAssertEqual(open["label"] as? String, "Do you want to allow downloads on “harbour.example”?")
    XCTAssertNil(raised["blocked_by"], "it took nothing from the click that raised it")

    // It was there already: a press behind it goes through, and is told all the same.
    XCTAssertNotNil(try act(.click, ref("ok"))["open_dialog"])
    // Aimed into the dialog: whoever sent that knows of it.
    XCTAssertNil(try act(.click, ref("allow"))["open_dialog"])
    // A second one over it is another matter.
    mac.nodes["sure"] = NodeInfo(role: "AXSheet")
    mac.dialogs = ["ask", "sure"]
    XCTAssertEqual((try act(.click, ref("allow"))["open_dialog"] as? JSON)?["role"] as? String, AXTree.shortRole("AXSheet"))
    // Closed again, and this press raises none.
    mac.onPress = nil
    mac.dialogs = []
    XCTAssertNil(try act(.click, ref("ok"))["open_dialog"])
  }

  func testTheParentsOfAnElementOutsideTheDialogAreNotAsked() throws {
    mac.nodes["ask"] = NodeInfo(role: "AXGroup", subrole: "AXDialog", label: "hello", frame: CGRect(x: 400, y: 300, width: 200, height: 80))
    mac.parents["ok"] = "ask"   // what a walk up would find, so that a walk shows
    mac.dialogs = ["ask"]
    XCTAssertNotNil(try act(.click, ref("ok"))["open_dialog"])
    let same = mac.nodes["ok"]!.frame
    mac.nodes["ask"]!.frame = same
    XCTAssertNil(try act(.click, ref("ok"))["open_dialog"])
  }

  func testABoundedLookIsLeftBehindWhenItsTimeIsUpAndKeepsWhatItFound() {
    let look = BoundedLook<String>(), held = DispatchSemaphore(value: 0), ended = expectation(description: "the work ended")
    let start = Date()
    XCTAssertNil(look.first(pid: 1, timeout: 0.05) { _, _ in held.wait(); ended.fulfill() })
    XCTAssertNil(look.first(pid: 1, timeout: 5) { _, found in found("second") }, "one look at a process at a time")
    XCTAssertEqual(look.first(pid: 2, timeout: 5) { _, found in found("other"); found("later") }, "other")
    // Handed over as it is found: the work goes on, and nobody waits for it.
    let rest = DispatchSemaphore(value: 0)
    XCTAssertEqual(look.first(pid: 3, timeout: 5) { _, found in found("sheet"); rest.wait() }, "sheet")
    XCTAssertLessThan(Date().timeIntervalSince(start), 4, "no look waited out its work or its time")
    rest.signal(); held.signal()
    wait(for: [ended], timeout: 5)
  }

  func testAScrollIsNotHeldUpByALookForADialog() throws {
    mac.nodes["ask"] = NodeInfo(role: "AXSheet", label: "Save?")
    mac.dialogs = ["ask"]
    mac.log = []
    XCTAssertNil(try act(.scroll, .point(CGPoint(x: 50, y: 50))) { $0.dy = 10 }["open_dialog"])
    XCTAssertFalse(mac.log.contains("dialogs?"))
  }

  func testRefusals() throws {
    XCTAssertEqual(code { var a = ActRequest(op: .click, window: 7); a.target = .point(.zero); return try self.runner.act(a) }, .notLeased)
    XCTAssertEqual(code { try self.act(.click, .ref("e99")) }, .staleRef)
    let gone = ref("ok"); mac.nodes["ok"] = nil
    XCTAssertEqual(code { try self.act(.click, gone) }, .staleRef, "a dead element is stale, never pressed")
    XCTAssertEqual(code { try self.act(.click, .point(CGPoint(x: 900, y: 5))) }, .badRequest)
    mac.locked = true
    XCTAssertEqual(code { try self.act(.click, .point(.zero)) }, .locked)
    mac.locked = false
    mac.windows[7]!.minimized = true
    XCTAssertEqual(code { try self.act(.click, .point(.zero)) }, .minimized)
    mac.windows[7]!.minimized = false
    _ = leases.stop()
    XCTAssertEqual(code { try self.act(.click, .point(.zero)) }, .stopped)
  }

  func testHiddenAppOverTheTargetPointIsRefusedAtTheMomentOfInput() throws {
    mac.windows[9] = WindowInfo(id: 9, pid: 300, bundle: "com.1password.1password", app: "1Password", frame: CGRect(x: 120, y: 120, width: 100, height: 100))
    XCTAssertEqual(code { try self.act(.click, .point(CGPoint(x: 50, y: 50))) }, .hiddenApp)
    XCTAssertTrue(mac.posted.isEmpty)
  }

  func testStaleGenerationAfterResize() throws {
    let t = ref("ok")
    mac.windows[7]!.frame.size = CGSize(width: 700, height: 400)
    XCTAssertEqual(code { try self.act(.click, t) { $0.generation = 1 } }, .staleGeneration)
  }

  func testFocusStolenByAnAccessibilityFocusIsRestored() throws {
    // Safari came forward when a web field got accessibility focus in phase 0.
    mac.stealFocusOnFocus = true
    let r = try act(.type, ref("field")) { $0.text = "hi" }
    XCTAssertEqual(r["took_focus"] as? Bool, true)
    XCTAssertEqual(r["focus_restored"] as? Bool, true)
    XCTAssertEqual(mac.front, 100)
    XCTAssertTrue(mac.log.contains("activate 100"))
  }

  // MARK: late focus after a delayed app activation

  var held: [() -> Void] = []
  var late: [JSON] = []
  func holdWatches() {
    runner.spawn = { [unowned self] in held.append($0) }
    runner.onLateFocus = { [unowned self] in late.append($0) }
  }

  func testAnAppThatComesForwardAfterTheReplyIsPutBackAndReported() throws {
    holdWatches()
    let r = try act(.click, ref("ok"))
    XCTAssertEqual(r["took_focus"] as? Bool, false, "nothing had happened by the reply")
    XCTAssertEqual(held.count, 1)
    var polls = 0
    mac.onPause = { polls += 1; if polls == 8 { self.mac.front = 200 } }   // the app activates itself 0.8 s in
    held.removeFirst()()
    XCTAssertEqual(mac.front, 100)
    XCTAssertEqual(late.count, 1)
    XCTAssertEqual(late.first?["event"] as? String, "took_focus")
    XCTAssertEqual(late.first?["restored"] as? Bool, true)
    XCTAssertEqual(late.first?["window"] as? Int, 7)
    XCTAssertEqual(late.first?["lease"] as? String, "L")
    XCTAssertEqual(late.first?["agent"] as? String, "clara")
  }

  func testAfterUserCouldHaveSwitchedAppsTheGrabIsReportedButLeftAlone() throws {
    holdWatches()
    _ = try act(.click, ref("ok"))
    leases.noteSwitchInput(now: t0.addingTimeInterval(0.5))   // a user shortcut or swipe could explain the switch
    mac.front = 200
    held.removeFirst()()
    XCTAssertEqual(mac.front, 200)
    XCTAssertFalse(mac.log.contains("activate 100"))
    XCTAssertEqual(late.count, 1)
    XCTAssertEqual(late.first?["restored"] as? Bool, false)
    XCTAssertEqual(late.first?["user_input"] as? Bool, true)
  }

  func testAClickInUsersOwnFrontAppDoesNotStopTheRestore() throws {
    holdWatches()
    _ = try act(.click, ref("ok"))
    // A click in the current app cannot switch apps. After an act of the helper's own it is not read as what
    // opened the app that came forward either: what the act sent is what brings its app forward.
    leases.noteSwitchInput(now: t0.addingTimeInterval(0.3), click: true)
    leases.placeSwitchInput(at: t0.addingTimeInterval(0.3), pid: 100)
    mac.front = 200
    held.removeFirst()()
    XCTAssertEqual(mac.front, 100)
    XCTAssertEqual(late.first?["restored"] as? Bool, true)
    XCTAssertNil(late.first?["user_input"])
  }

  func testThePersonsReturnDoesNotStopTheRestoreAfterAnActOfTheHelpersOwn() throws {
    holdWatches()
    _ = try act(.click, ref("ok"))
    leases.noteOpenInput(now: t0.addingTimeInterval(0.3))       // a person who is writing presses Return all the time
    mac.front = 200
    held.removeFirst()()
    XCTAssertEqual(mac.front, 100)
    XCTAssertEqual(late.first?["restored"] as? Bool, true)
    XCTAssertNil(late.first?["user_input"])
    XCTAssertNil(late.first?["note"])
  }

  func testAnOlderClickInUsersOwnFrontAppDoesNotStopTheRestore() throws {
    holdWatches()
    leases.noteSwitchInput(now: t0.addingTimeInterval(-2.5), click: true)
    leases.placeSwitchInput(at: t0.addingTimeInterval(-2.5), pid: 100)   // longer ago than an act's own input is given
    _ = try act(.click, ref("ok"))
    mac.front = 200
    held.removeFirst()()
    XCTAssertEqual(mac.front, 100)
    XCTAssertEqual(late.first?["restored"] as? Bool, true)
  }

  func testAnActHandsItsAppsFrontBackWhateverThePersonPressedJustBefore() throws {
    mac.stealFocusOnFocus = true                                // the act's app comes forward while the act runs
    leases.noteOpenInput(now: t0.addingTimeInterval(-0.4))      // and the person pressed Return a moment before
    let click = t0.addingTimeInterval(0.1)
    leases.noteSwitchInput(now: click, click: true)
    leases.placeSwitchInput(at: click, pid: 100)                // and clicked in the app they are in
    let r = try act(.type, ref("field")) { $0.text = "hi" }
    XCTAssertEqual(r["took_focus"] as? Bool, true)
    XCTAssertEqual(r["focus_restored"] as? Bool, true, "the act's own focus write brought it forward, not their key")
    XCTAssertNil(r["focus_note"])
    XCTAssertEqual(mac.front, 100)
    XCTAssertTrue(mac.log.contains("activate 100"))
  }

  // MARK: an act whose app is in front where another was says so, in its reply or in its refusal

  func testAnActSaysAFrontItLeftForASwitchOfThePersonsOwn() throws {
    holdWatches()
    mac.stealFocusOnFocus = true                                // the act's app comes forward while the act runs
    leases.noteSwitchInput(now: t0.addingTimeInterval(0.1))     // and the person pressed a shortcut since it began
    let r = try act(.type, ref("field")) { $0.text = "hi" }
    XCTAssertEqual(r["took_focus"] as? Bool, true, "never took_focus false with the app left in front")
    XCTAssertEqual(r["focus_restored"] as? Bool, false)
    XCTAssertEqual(r["focus_note"] as? String, Left.switched.note)
    XCTAssertEqual(mac.front, 200)
    XCTAssertFalse(mac.log.contains("activate 100"))
    XCTAssertTrue(held.isEmpty, "the reply said it: no watch is left to say it again")
  }

  func testAnActSaysAFrontItLeftBecauseThePersonClickedInTheApp() throws {
    mac.stealFocusOnFocus = true
    let click = t0.addingTimeInterval(0.1)
    leases.noteSwitchInput(now: click, click: true)
    leases.placeSwitchInput(at: click, pid: 200)                // the person clicked in the app that came forward
    let r = try act(.type, ref("field")) { $0.text = "hi" }
    XCTAssertEqual(r["took_focus"] as? Bool, true)
    XCTAssertEqual(r["focus_restored"] as? Bool, false)
    XCTAssertEqual(r["focus_note"] as? String, Left.clicked.note)
    XCTAssertEqual(mac.front, 200)
    XCTAssertFalse(mac.log.contains("activate 100"))
  }

  func testAClickOfThePersonsThatIsNotPlacedYetIsSaidAsASwitch() throws {
    mac.stealFocusOnFocus = true
    leases.noteSwitchInput(now: t0.addingTimeInterval(0.1), click: true)   // its hit test does not come back
    let r = try act(.type, ref("field")) { $0.text = "hi" }
    XCTAssertEqual(r["took_focus"] as? Bool, true)
    XCTAssertEqual(r["focus_restored"] as? Bool, false)
    XCTAssertEqual(r["focus_note"] as? String, Left.switched.note)
    XCTAssertEqual(mac.front, 200)
    XCTAssertFalse(mac.log.contains("activate 100"))
  }

  func testAClickOfThePersonsThatIsPlacedALookLaterInTheirOwnAppDoesNotStopTheRestore() throws {
    holdWatches()
    mac.stealFocusOnFocus = true
    runner.lateFocusPoll = 0.0725                               // a length that no other wait of this act has
    let click = t0.addingTimeInterval(0.1)
    leases.noteSwitchInput(now: click, click: true)             // its hit test has not come back when the act looks
    mac.onPause = { [unowned self] in if mac.paused.last == 0.0725 { leases.placeSwitchInput(at: click, pid: 100) } }
    let r = try act(.type, ref("field")) { $0.text = "hi" }
    XCTAssertEqual(r["took_focus"] as? Bool, true)
    XCTAssertEqual(r["focus_restored"] as? Bool, true, "in the app they were in: it did not bring the act's app forward")
    XCTAssertNil(r["focus_note"])
    XCTAssertEqual(mac.front, 100)
  }

  /// A press that opens a dialog: its app comes forward for the dialog, and the press does not return while the
  /// dialog is up. The act ends as a timeout.
  private func pressThatDoesNotReturn() -> ScreenError? {
    mac.onPerform = { [unowned self] _ in mac.front = 200 }
    mac.axResult = .stillRunning
    var refused: ScreenError?
    XCTAssertThrowsError(try act(.click, ref("ok"))) { refused = $0 as? ScreenError }
    XCTAssertEqual(refused?.code, .timeout)
    return refused
  }

  func testAnActThatFailsHandsTheFrontBackWhateverThePersonPressedJustBefore() {
    holdWatches()
    leases.noteOpenInput(now: t0.addingTimeInterval(-0.4))      // the person pressed Return a moment before
    let refused = pressThatDoesNotReturn()
    XCTAssertEqual(mac.front, 100, "the person's next Return does not answer the dialog")
    XCTAssertEqual(mac.log.filter { $0.hasPrefix("activate") }, ["activate 100"])
    XCTAssertEqual(refused?.extra["took_focus"] as? Bool, true, "and the refusal says what a reply would")
    XCTAssertEqual(refused?.extra["focus_restored"] as? Bool, true)
    XCTAssertNil(refused?.extra["focus_note"])
    XCTAssertEqual(held.count, 1, "its app is watched for the two seconds after, as after any act")
  }

  func testAnActThatFailsSaysAFrontItLeftInItsRefusal() {
    holdWatches()
    leases.noteSwitchInput(now: t0.addingTimeInterval(0.1))     // a shortcut of the person's since the act began
    let refused = pressThatDoesNotReturn()
    XCTAssertEqual(mac.front, 200)
    XCTAssertFalse(mac.log.contains("activate 100"))
    XCTAssertEqual(refused?.extra["took_focus"] as? Bool, true)
    XCTAssertEqual(refused?.extra["focus_restored"] as? Bool, false)
    XCTAssertEqual(refused?.extra["focus_note"] as? String, Left.switched.note)
    XCTAssertTrue(held.isEmpty)
  }

  func testAnActThatFailsWhereTheFrontMayNotBeBroughtBackSaysSoInItsRefusal() throws {
    // Another agent holds the foreground: the front is theirs to arrange, and the refusal says what a reply would.
    try leases.set(Lease(id: "F", agent: Agent(id: "doc", name: "Doc", colour: ""), window: nil, expires: t0.addingTimeInterval(60)))
    let refused = pressThatDoesNotReturn()
    XCTAssertEqual(mac.front, 200)
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("activate") })
    XCTAssertEqual(refused?.extra["took_focus"] as? Bool, true)
    XCTAssertEqual(refused?.extra["focus_restored"] as? Bool, false)
    XCTAssertNil(refused?.extra["focus_note"])
  }

  func testAnActThatThePersonsClickInItsWindowEndedSaysWhyItsAppIsInFront() {
    mac.onPost = { [unowned self] _ in
      mac.front = 200
      _ = leases.noteUserInput(window: 7, now: t0.addingTimeInterval(1), kind: "click")
    }
    var refused: ScreenError?
    XCTAssertThrowsError(try act(.type, nil) { $0.text = "abc" }) { refused = $0 as? ScreenError }
    XCTAssertEqual(refused?.code, .userActive)
    XCTAssertEqual(mac.front, 200, "theirs: not handed back")
    XCTAssertFalse(mac.log.contains("activate 100"))
    XCTAssertEqual(refused?.extra["took_focus"] as? Bool, true)
    XCTAssertEqual(refused?.extra["focus_restored"] as? Bool, false)
    XCTAssertEqual(refused?.extra["focus_note"] as? String, Left.clicked.note)
  }

  func testAnActThatFailsWithItsAppBehindSaysNothingOfTheFront() {
    mac.axResult = .stillRunning
    var refused: ScreenError?
    XCTAssertThrowsError(try act(.click, ref("ok"))) { refused = $0 as? ScreenError }
    XCTAssertEqual(refused?.code, .timeout)
    XCTAssertNil(refused?.extra["took_focus"])
    XCTAssertNil(refused?.extra["focus_restored"])
    XCTAssertNil(refused?.extra["focus_note"])
    XCTAssertTrue(mac.log.filter { $0.hasPrefix("activate") }.isEmpty)
  }

  func testWatchesForConcurrentActionsOnOtherWindowsBothStand() throws {
    holdWatches()
    mac.windows[8] = WindowInfo(id: 8, pid: 300, bundle: "com.example.other", app: "Other", frame: CGRect(x: 800, y: 100, width: 300, height: 300))
    try leases.set(Lease(id: "M", agent: Agent(name: "doc", colour: "#00a"), window: 8, expires: t0.addingTimeInterval(60)))
    runner.refs.observe(8, size: mac.windows[8]!.frame.size)
    mac.nodes["b"] = NodeInfo(role: "AXButton", label: "B", actions: ["AXPress"], frame: CGRect(x: 850, y: 150, width: 60, height: 30))
    var b = ActRequest(op: .click, window: 8); b.lease = "M"; b.target = .ref(runner.refs.ref(for: "b", window: 8))
    // The second action runs whole while the first is mid-press, so its watch starts first and the first's after.
    mac.onPerform = { [unowned self] e in if e == "ok" { mac.onPerform = nil; _ = try! runner.act(b) } }
    _ = try act(.click, ref("ok"))
    XCTAssertEqual(held.count, 2)
    mac.front = 200   // the first action's app comes forward; the second's watch must not swallow it
    held.removeFirst()()
    XCTAssertEqual(late.count, 0, "not the second action's app, and its watch defers to the first's")
    held.removeFirst()()
    XCTAssertEqual(late.count, 1)
    XCTAssertEqual(late.first?["agent"] as? String, "clara")
    XCTAssertEqual(mac.front, 100)
  }

  func testTakingTheForegroundLeaseEndsWatches() throws {
    holdWatches()
    _ = try act(.click, ref("ok"))
    runner.endWatches()   // screen_open with foreground: true brings an app forward on purpose
    mac.front = 200
    held.removeFirst()()
    XCTAssertEqual(mac.front, 200)
    XCTAssertTrue(late.isEmpty)
  }

  func testAForegroundActionEndsWatchesSoNothingFightsIt() throws {
    holdWatches()
    try leases.set(Lease(id: "F", agent: Agent(name: "clara", colour: "#0a0"), window: nil, expires: t0.addingTimeInterval(60)))
    _ = try act(.click, ref("ok"))
    _ = try act(.click, .point(CGPoint(x: 50, y: 50))) { $0.method = .foreground }   // brings the target forward on purpose
    held.removeFirst()()
    XCTAssertEqual(mac.front, 200)
    XCTAssertTrue(late.isEmpty)
  }

  func testAThirdAppComingForwardIsNotTheAction() throws {
    holdWatches()
    _ = try act(.click, ref("ok"))
    mac.front = 300
    held.removeFirst()()
    XCTAssertEqual(mac.front, 300)
    XCTAssertTrue(late.isEmpty)
  }

  func testAfterUserSwitchedToAnotherAppAGrabGoesBackToThatApp() throws {
    holdWatches()
    var clock = t0
    runner.now = { clock }
    _ = try act(.click, ref("ok"))
    var polls = 0
    mac.onPause = { polls += 1
      if polls == 2 { self.leases.noteSwitchInput(now: self.t0.addingTimeInterval(0.2), click: true); self.leases.placeSwitchInput(at: self.t0.addingTimeInterval(0.2), pid: 300); self.mac.front = 300 }
      // Longer after that click than an act's own input is given: the click did not open what comes forward now.
      if polls == 6 { clock = self.t0.addingTimeInterval(3); self.mac.front = 200 }
    }
    held.removeFirst()()
    XCTAssertEqual(mac.front, 300, "back to the app the user switched to, not the one at the start")
    XCTAssertEqual(late.first?["user_input"] as? Bool, nil, "a click in the current app is not a switch away from it")
  }

  func testAGrabAfterAnotherAppCameForwardOnItsOwnGoesBackToThatApp() throws {
    holdWatches()
    _ = try act(.click, ref("ok"))
    var polls = 0
    mac.onPause = { polls += 1; if polls == 2 { self.mac.front = 300 }; if polls == 6 { self.mac.front = 200 } }
    held.removeFirst()()
    // The app that came forward on its own was in front at the look just before the grab, so the person's keys
    // were going there. The front goes back to it, and not to the app from the act's start, which they may have
    // left by a move the helper did not see.
    XCTAssertEqual(mac.front, 300)
    XCTAssertFalse(mac.log.contains("activate 100"))
    XCTAssertEqual(mac.log.filter { $0 == "activate 300" }.count, 1)
    XCTAssertEqual(late.first?["restored"] as? Bool, true)
    XCTAssertNil(late.first?["note"])
    XCTAssertNil(late.first?["user_input"])
  }

  func testAClickStillUnplacedAtTheLastLookReportsWithoutRestoring() throws {
    holdWatches()
    runner.lateFocusWatch = 0.5
    _ = try act(.click, ref("ok"))
    leases.noteSwitchInput(now: t0.addingTimeInterval(0.2), click: true)   // its hit test never returns in time
    mac.front = 200
    held.removeFirst()()
    XCTAssertEqual(mac.front, 200)
    XCTAssertEqual(late.count, 1, "never dropped")
    XCTAssertEqual(late.first?["user_input"] as? Bool, true)
  }

  func testWhatUserDidSinceTheActionDecidesTheRestore() {
    let at = t0.addingTimeInterval(1)
    XCTAssertEqual(leases.switchInput(since: t0, front: 100, target: 200), .none)
    leases.noteSwitchInput(now: at, click: true)
    XCTAssertEqual(leases.switchInput(since: t0, front: 100, target: 200), .pending, "the app it went to may already be in front")
    leases.placeSwitchInput(at: at, pid: 100)
    XCTAssertEqual(leases.switchInput(since: t0, front: 100, target: 200), .none, "a click in the current app")
    XCTAssertEqual(leases.switchInput(since: t0, front: 300, target: 200), .could)
    leases.placeSwitchInput(at: at, pid: 200)
    XCTAssertEqual(leases.switchInput(since: t0, front: 100, target: 200), .intoTarget)
    XCTAssertEqual(leases.switchInput(since: at, front: 100, target: 200), .none, "only input after the action began")
    // What `switchInput` reads as unable to switch apps may still have opened what came forward.
    leases.placeSwitchInput(at: at, pid: 100)
    XCTAssertTrue(leases.openedSince(t0, front: 100), "a click in the app they are in")
    XCTAssertFalse(leases.openedSince(at, front: 100), "only input since then")
    XCTAssertFalse(leases.openedSince(t0, front: 300), "a click in another app is a switch, not an opening")
    leases.noteOpenInput(now: at.addingTimeInterval(1))
    XCTAssertTrue(leases.openedSince(at, front: 300), "Return or Enter, wherever they are")
    XCTAssertEqual(leases.switchInput(since: at, front: 300, target: 200), .none, "and it is no shortcut: it switches no app by itself")
    // A click in the app that came forward is theirs for certain only while nothing after it may have taken them
    // away again.
    leases.placeSwitchInput(at: at, pid: 200)
    XCTAssertEqual(leases.switchInput(since: t0, front: 100, target: 200), .intoTarget, "Return after the click switches no app")
    leases.noteSwitchInput(now: at.addingTimeInterval(2))
    XCTAssertEqual(leases.switchInput(since: t0, front: 100, target: 200), .could, "a shortcut after the click: they may have left again")
  }

  func testUserClickingTheTargetIsNoGrab() throws {
    holdWatches()
    _ = try act(.click, ref("ok"))
    var polls = 0
    mac.onPause = { polls += 1
      if polls == 2 { self.leases.noteSwitchInput(now: self.t0.addingTimeInterval(0.2), click: true); self.mac.front = 200 }
      if polls == 4 { self.leases.placeSwitchInput(at: self.t0.addingTimeInterval(0.2), pid: 200) }
    }
    held.removeFirst()()
    XCTAssertEqual(mac.front, 200)
    XCTAssertTrue(late.isEmpty, "the user chose the app")
  }

  func testTheNextActionSettlesAWatchBeforeReadingFocus() throws {
    holdWatches()
    _ = try act(.click, ref("ok"))
    mac.front = 200   // stolen while the agent already sends its next action
    let r = try act(.click, ref("ok"))
    XCTAssertEqual(late.count, 1, "the steal is reported by the settle")
    XCTAssertEqual(mac.front, 100, "the user's app, not the thief, is what the next action protects")
    XCTAssertEqual(r["took_focus"] as? Bool, false)
    var polls = 0
    mac.onPause = { polls += 1 }
    held.removeFirst()()
    XCTAssertEqual(polls, 1, "the superseded watch ends at its first look")
    XCTAssertEqual(late.count, 1)
  }

  func testAWatchEndsAfterItsWindowWithNothingToDo() throws {
    holdWatches()
    runner.lateFocusWatch = 1; runner.lateFocusPoll = 0.1
    _ = try act(.click, ref("ok"))
    var polls = 0
    mac.onPause = { polls += 1 }
    held.removeFirst()()
    XCTAssertEqual(polls, 10)
    mac.front = 200   // after the window: not watched any more, and no later action reads it as a steal
    _ = try act(.click, ref("ok"))
    XCTAssertTrue(late.isEmpty)
  }

  func testForegroundActionsAndRefusalsStartNoWatch() throws {
    holdWatches()
    try leases.set(Lease(id: "F", agent: Agent(name: "clara", colour: "#0a0"), window: nil, expires: t0.addingTimeInterval(60)))
    _ = try act(.click, .point(CGPoint(x: 50, y: 50))) { $0.method = .foreground }
    _ = code { try self.act(.click, .ref("e99")) }
    XCTAssertTrue(held.isEmpty)
  }

  func testAnEventClickThatRaisesTheWindowOverOtherAppsSaysSo() throws {
    mac.inFront = [9]; mac.raiseOnPost = true
    let r = try act(.click, .point(CGPoint(x: 50, y: 50))) { $0.method = .event }
    XCTAssertEqual(r["raised"] as? Bool, true)
  }

  func testAnUnchangedOrderOrACovererThatWentAwayIsNotARaise() throws {
    mac.inFront = [9]
    XCTAssertNil(try act(.click, .point(CGPoint(x: 50, y: 50))) { $0.method = .event }["raised"])
    // The user minimised or moved the covering window: it is no longer in front, but not behind either.
    mac.onPost = { _ in self.mac.inFront = [] }
    XCTAssertNil(try act(.click, .point(CGPoint(x: 50, y: 50))) { $0.method = .event }["raised"])
  }

  func testUserUsingTheWindowExplainsTheChangeItself() throws {
    mac.inFront = [9]; mac.raiseOnPost = true
    mac.onPost = { _ in _ = self.leases.noteUserInput(window: 7, now: self.t0.addingTimeInterval(0.1), kind: "click") }
    runner.now = { [unowned self] in self.t0 }
    // User input cancels the action, so the agent takes no credit for the change.
    XCTAssertThrowsError(try act(.click, .point(CGPoint(x: 50, y: 50))) { $0.method = .event }) {
      XCTAssertEqual(($0 as? ScreenError)?.code, .userActive)
    }
  }

  func testForegroundActionsNeverReportRaised() throws {
    try leases.set(Lease(id: "F", agent: Agent(name: "clara", colour: "#0a0"), window: nil, expires: t0.addingTimeInterval(60)))
    mac.inFront = [9]; mac.raiseOnPost = true
    let r = try act(.click, .point(CGPoint(x: 50, y: 50))) { $0.method = .foreground }
    XCTAssertNil(r["raised"])
  }

  func testKeysThatLeftTheFieldAsItWasAreAMissAndNothingFollowsThem() throws {
    mac.values["field"] = "draft"
    mac.onPaste = { _ in XCTFail("nothing is pasted after keys that may have landed elsewhere"); return "Edit > Paste" }
    var e: ScreenError?
    XCTAssertThrowsError(try act(.type, ref("field")) { $0.text = " more" }) { e = $0 as? ScreenError }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.extra["reason"] as? String, "delivery_unknown")
    XCTAssertEqual(e?.retryable, false, "the keys went, so the same call is not safe to send again")
    XCTAssertEqual(e?.extra["typed_chars"] as? Int, 5)
    XCTAssertFalse(e?.detail.contains("more") ?? true, "typed text is never repeated")
    XCTAssertEqual(mac.values["field"], "draft")
    XCTAssertEqual(mac.posted.count, 10, "five characters, down and up, once")
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("insert ") || $0.hasPrefix("paste ") || $0.hasPrefix("replace-selection ") },
                   "no second path carries the text")
  }

  func testUserClickingTheWindowCancelsTheActionInFlight() throws {
    var downs = 0
    mac.onPost = { [unowned self] e in
      if case .mouse(.down, _, _, _, _, _) = e { downs += 1; _ = self.leases.noteUserInput(window: 7, now: self.t0.addingTimeInterval(1)) }
    }
    XCTAssertEqual(code { try self.act(.click, .point(CGPoint(x: 10, y: 10))) { $0.method = .event; $0.count = 2 } }, .userActive)
    XCTAssertEqual(downs, 1, "the second click never went")
    if case .mouse(.up, _, _, _, _, _)? = mac.posted.last {} else { XCTFail("the button is released, not left held") }
  }

  func testPointClickReportsNoEffectWhenAViewSwallowsIt() throws {
    let still = [UInt8](repeating: 50, count: 400)
    mac.probes = [still, still]
    let r = try act(.click, .point(CGPoint(x: 10, y: 10)))
    XCTAssertEqual(r["method_used"] as? String, "event")
    XCTAssertEqual(r["effect"] as? String, "no_effect")
    // Window-targeted events carry the window-local point.
    guard case let .mouse(_, _, global, local, _, _)? = mac.posted.first else { return XCTFail() }
    XCTAssertEqual(global, CGPoint(x: 110, y: 110)); XCTAssertEqual(local, CGPoint(x: 10, y: 10))

    var changed = still; for i in 0..<50 { changed[i] = 250 }
    mac.probes = [still, changed]
    XCTAssertEqual(try act(.click, .point(CGPoint(x: 10, y: 10)))["effect"] as? String, "changed")
  }

  func testPointClickPrefersTheElementUnderIt() throws {
    mac.candidates = [
      ("web", NodeInfo(role: "AXWebArea", actions: ["AXPress"]), false, false, 7),
      ("link", NodeInfo(role: "AXLink", label: "More", actions: ["AXPress"]), false, false, 7),
    ]
    let still = [UInt8](repeating: 50, count: 400)
    mac.probes = [still, still]
    let r = try act(.click, .point(CGPoint(x: 10, y: 10)))
    XCTAssertEqual(r["method_used"] as? String, "ax")
    XCTAssertEqual(r["picked"] as? String, "link \"More\"")
    XCTAssertEqual(r["effect"] as? String, "unknown", "a button press that changes nothing on screen is not reported as swallowed")
    XCTAssertEqual(mac.probes.count, 2, "no captures spent on an accessibility press")
    mac.probes = []
    // An element from another window (occluding) is never pressed.
    mac.candidates = [("other", NodeInfo(role: "AXButton", label: "X", actions: ["AXPress"]), false, false, 8)]
    XCTAssertEqual(try act(.click, .point(CGPoint(x: 10, y: 10)))["method_used"] as? String, "event")
  }

  /// The reply says what a click was aimed at whichever way it went. One pressed through accessibility names what
  /// was pressed. One sent to its point names what is under the point.
  func testAClickSentToItsPointNamesWhatIsUnderIt() throws {
    mac.candidates = [("ok", mac.nodes["ok"]!, false, false, 7)]
    let byEvent = try act(.click, .point(CGPoint(x: 70, y: 65))) { $0.method = .event }
    XCTAssertEqual(byEvent["method_used"] as? String, "event")
    XCTAssertEqual(byEvent["acted"] as? NSDictionary, ["role": "button", "label": "OK"] as NSDictionary)
    XCTAssertNil(byEvent["picked"], "nothing was pressed through accessibility")
    // A press the element refused goes on as an event to the same point.
    mac.performResults["AXPress"] = .unsupported("AXError -25206")
    let refused = try act(.click, .point(CGPoint(x: 70, y: 65)))
    XCTAssertEqual(refused["method_used"] as? String, "event")
    XCTAssertEqual(refused["acted"] as? NSDictionary, ["role": "button", "label": "OK"] as NSDictionary)
    XCTAssertNil(refused["picked"])
    // The real pointer.
    try leases.set(Lease(id: "F", agent: Agent(name: "clara", colour: ""), window: nil, expires: t0.addingTimeInterval(60)))
    let real = try act(.click, .point(CGPoint(x: 70, y: 65))) { $0.method = .foreground }
    XCTAssertEqual(real["method_used"] as? String, "foreground")
    XCTAssertEqual(real["acted"] as? NSDictionary, ["role": "button", "label": "OK"] as NSDictionary)
    // What another window of the app has under the point is not what a click in this window is aimed at.
    mac.candidates = [("other", NodeInfo(role: "AXButton", label: "X", actions: ["AXPress"]), false, false, 8)]
    let covered = try act(.click, .point(CGPoint(x: 70, y: 65))) { $0.method = .event }
    XCTAssertEqual(covered["method_used"] as? String, "event")
    XCTAssertNil(covered["acted"])
    // Nor is an element that cannot say which window it is in. System chrome's elements sit in no accessibility
    // window, so there the one under the point is the chrome's own.
    mac.candidates = [(element: "ok", info: mac.nodes["ok"]!, selectable: false, focusable: false, window: nil)]
    XCTAssertNil(try act(.click, .point(CGPoint(x: 70, y: 65))) { $0.method = .event }["acted"])
    try dock()
    mac.candidates = [(element: "safari", info: mac.nodes["safari"]!, selectable: false, focusable: false, window: nil)]
    let inDock = try dockAct(.click, .point(CGPoint(x: 70, y: 40))) { $0.method = .event }
    XCTAssertEqual(inDock["method_used"] as? String, "event")
    XCTAssertEqual(inDock["acted"] as? NSDictionary, ["role": "dockItem", "label": "Safari"] as NSDictionary)
  }

  func testConsentClickByAutoStaysInTheBackgroundAndIsNotSentAgain() throws {
    mac.windows[7]!.bundle = "com.apple.UserNotificationCenter"
    let point = Target.point(CGPoint(x: 75, y: 65))
    // No foreground lease: a plain click on a prompt by auto is a background act, and one that did nothing is
    // answered as that. Sending it again by hid is the caller's decision, under the foreground lease.
    mac.picture = ([1], [1])
    let r = try act(.click, point) { $0.consent = true }
    XCTAssertEqual(mac.log.filter { $0.hasSuffix("event") }, ["event", "event", "event"])
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("activate") || $0.hasPrefix("raise") || $0 == "fg-event" })
    XCTAssertEqual(r["method_used"] as? String, "event")
    XCTAssertEqual(r["effect"] as? String, "no_effect")
    XCTAssertNil(r["reason"])
  }

  func testHIDClosesAPromptWithoutRaisingItUnderTheForegroundLease() throws {
    mac.windows[7]!.bundle = "com.apple.UserNotificationCenter"
    let point = Target.point(CGPoint(x: 75, y: 65))
    XCTAssertEqual(code { try self.act(.click, point) { $0.method = .hid } }, .notLeased)
    try leases.set(Lease(id: "F", agent: Agent(name: "clara", colour: ""), window: nil, expires: t0.addingTimeInterval(60)))
    mac.picture = ([1], [1])
    mac.activateWorks = false
    mac.onPost = { [unowned self] event in
      if case .mouse(.up, _, _, _, _, _) = event { self.mac.windows.removeValue(forKey: 7) }
    }
    let r = try act(.click, point) { $0.method = .hid; $0.consent = true }
    XCTAssertEqual(mac.log.filter { $0.hasSuffix("event") }, ["fg-event", "fg-event", "fg-event"])
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("activate") || $0.hasPrefix("raise") })
    XCTAssertEqual(r["method_used"] as? String, "hid")
    XCTAssertEqual(r["basis"] as? [String], ["window_closed"])
    XCTAssertEqual(r["effect"] as? String, "changed")
  }

  func testConsentRejectsKeysAndReportsAnUnansweredPress() throws {
    mac.windows[7]!.bundle = "com.apple.accessibility.universalAccessAuthWarn"
    let refused = error { try self.act(.type, nil) { $0.text = "x" } }
    XCTAssertEqual(refused?.extra["reason"] as? String, "keys_on_consent")
    let written = error { try self.act(.setValue, ref("ok")) { $0.text = "x" } }
    XCTAssertEqual(written?.extra["reason"] as? String, "keys_on_consent")
    XCTAssertTrue(written?.detail.hasSuffix("instead.") == true)
    XCTAssertTrue(mac.posted.isEmpty)
    // An AXPress that says it worked and changed nothing is no_effect, in the background, and not sent again.
    mac.picture = ([1], [1])
    let pressed = try act(.press, ref("ok"))
    XCTAssertTrue(mac.log.contains("perform ok AXPress"))
    XCTAssertEqual(pressed["method_used"] as? String, "ax")
    XCTAssertEqual(pressed["effect"] as? String, "no_effect")
    XCTAssertNil(pressed["reason"])
    XCTAssertTrue(mac.posted.isEmpty)
    // The same press by hid that shows no change is consent_unreachable, not retried, with the prompt named.
    try leases.set(Lease(id: "F", agent: Agent(name: "clara", colour: ""), window: nil, expires: t0.addingTimeInterval(60)))
    let r = try act(.press, ref("ok")) { $0.method = .hid }
    XCTAssertEqual(r["method_used"] as? String, "hid")
    XCTAssertEqual(r["reason"] as? String, "consent_unreachable")
    XCTAssertEqual((r["blocked_by"] as? JSON)?["window"] as? Int, 7)
    XCTAssertEqual(r["retryable"] as? Bool, false)
  }

  func testConsentFlagOnAnUnknownBundleSaysWhyAndSendsNothing() throws {
    let refused = error { try self.act(.click, .point(CGPoint(x: 75, y: 65))) { $0.consent = true } }
    XCTAssertEqual(refused?.code, .noWindow)
    XCTAssertTrue(refused?.detail.contains("not a privacy prompt this helper knows") == true)
    XCTAssertTrue(mac.posted.isEmpty)
  }

  func testHIDChecksTheWindowAgainAfterThePointerMoves() throws {
    try leases.set(Lease(id: "F", agent: Agent(name: "clara", colour: ""), window: nil, expires: t0.addingTimeInterval(60)))
    mac.onPost = { [unowned self] _ in self.mac.windows.removeValue(forKey: 7) }
    let refused = error { try self.act(.click, .point(CGPoint(x: 75, y: 65))) { $0.method = .hid } }
    XCTAssertEqual(refused?.extra["reason"] as? String, "point_obstructed")
    XCTAssertEqual(refused?.extra["input_sent"] as? Bool, false)
    XCTAssertEqual(mac.posted.count, 1)
  }

  func testForegroundNeedsTheLeaseRaisesAndPutsThePointerBack() throws {
    XCTAssertEqual(code { try self.act(.click, .point(CGPoint(x: 10, y: 10))) { $0.method = .foreground } }, .notLeased)
    try leases.set(Lease(id: "F", agent: Agent(name: "clara", colour: ""), window: nil, expires: t0.addingTimeInterval(60)))
    let r = try act(.click, .point(CGPoint(x: 10, y: 10))) { $0.method = .foreground }
    XCTAssertEqual(r["method_used"] as? String, "foreground")
    XCTAssertEqual(Array(mac.log.drop { !$0.hasPrefix("activate") }.prefix(2)), ["activate 200", "raise 7"])
    // The pointer goes back once the events are sent; only the effect check's reads follow.
    XCTAssertEqual(mac.log.drop { $0 != "fg-event" }.first { $0 != "fg-event" }, "warp")
    XCTAssertEqual(mac.pointerAt, CGPoint(x: 1, y: 1))
  }

  func testDragAutoAsksForForeground() throws {
    let e = error { try self.act(.drag, .point(.zero)) { $0.to = .point(CGPoint(x: 50, y: 50)) } }
    XCTAssertEqual(e?.code, .needsForeground)
    // The way out is the act's own `method`: an act takes no `foreground` field.
    XCTAssertEqual(e?.detail, "drags only work in the foreground; retry with method foreground")
  }

  func testScrollTableRefUsesItsVisibleViewport() throws {
    mac.nodes["table"] = NodeInfo(role: "AXTable", frame: CGRect(x: 120, y: 150, width: 300, height: 600))
    mac.nodes["viewport"] = NodeInfo(role: "AXScrollArea", frame: CGRect(x: 120, y: 150, width: 300, height: 100))
    mac.parents["table"] = "viewport"
    for method in [InputMethod.auto, .foreground] {
      if method == .foreground { try foregroundLease() }
      _ = try act(.scroll, ref("table")) { $0.dy = 1; $0.method = method }
      guard case let .scroll(_, dy, _, global, _)? = mac.posted.last else { return XCTFail("missing wheel") }
      XCTAssertEqual(global, CGPoint(x: 270, y: 200))
      XCTAssertEqual(dy, -1)
      mac.posted.removeAll()
    }
  }

  func testScrollRefClipsToOuterViewportAndWindowAndRefusesWhenHidden() throws {
    mac.nodes["table"] = NodeInfo(role: "AXTable", frame: CGRect(x: 20, y: 40, width: 500, height: 700))
    mac.nodes["inner"] = NodeInfo(role: "AXScrollArea", frame: CGRect(x: 20, y: 80, width: 400, height: 300))
    mac.nodes["outer"] = NodeInfo(role: "AXScrollArea", frame: CGRect(x: 30, y: 50, width: 500, height: 150))
    mac.parents["table"] = "inner"
    mac.parents["inner"] = "outer"
    _ = try act(.scroll, ref("table")) { $0.dy = 1 }
    guard case let .scroll(_, _, _, global, _)? = mac.posted.last else { return XCTFail("missing wheel") }
    XCTAssertEqual(global, CGPoint(x: 260, y: 150))
    mac.posted.removeAll()
    mac.nodes["outer"] = NodeInfo(role: "AXScrollArea", frame: CGRect(x: 20, y: 400, width: 400, height: 100))
    let target = ref("table")
    let failure = error { try self.act(.scroll, target) { $0.dy = 1 } }
    XCTAssertEqual(failure?.code, .badRequest)
    XCTAssertEqual(failure?.retryable, false)
    XCTAssertTrue(mac.posted.isEmpty)
  }

  func testScrollDirectionAndTicks() throws {
    _ = try act(.scroll, .point(CGPoint(x: 10, y: 10))) { $0.dy = 3 }
    let ticks = mac.posted.compactMap { e -> Int32? in if case let .scroll(_, dy, _, _, _) = e { return dy }; return nil }
    XCTAssertEqual(ticks, [-1, -1, -1], "dy > 0 scrolls toward the end, which is a negative wheel")
  }

  func testCancellingMidCombinationReleasesEveryKey() throws {
    try leases.set(Lease(id: "F", agent: Agent(name: "clara", colour: ""), window: nil, expires: t0.addingTimeInterval(60)))
    var n = 0
    mac.onPost = { [unowned self] _ in n += 1; if n == 2 { _ = self.leases.noteUserInput(window: nil, now: self.t0.addingTimeInterval(1)) } }
    XCTAssertEqual(code { try self.act(.keys, nil) { $0.keys = try! Keys.parseSequence("cmd+s cmd+w"); $0.method = .foreground } }, .userActive)
    let keys = mac.posted.compactMap { e -> KeyEventSpec? in if case let .key(k) = e { return k }; return nil }
    XCTAssertEqual(keys.count, 4, "cmd+s went out whole, cmd+w never started")
    XCTAssertEqual(keys.filter(\.down).count, keys.filter { !$0.down }.count, "every key down has its key up")
  }

  func testCancellingMidTextReleasesTheKey() throws {
    var n = 0
    mac.onPost = { [unowned self] _ in n += 1; if n == 3 { _ = self.leases.noteUserInput(window: 7, now: self.t0.addingTimeInterval(1)) } }
    XCTAssertEqual(code { try self.act(.type, nil) { $0.text = "abcdef" } }, .userActive)
    let keys = mac.posted.compactMap { e -> KeyEventSpec? in if case let .key(k) = e { return k }; return nil }
    XCTAssertEqual(keys.filter(\.down).count, keys.filter { !$0.down }.count)
  }

  func testKeysNeverGoToAnotherWindowOfTheApp() throws {
    mac.keyWindow = 8   // The user is typing in the app's other window
    XCTAssertEqual(code { try self.act(.keys, nil) { $0.keys = try! Keys.parseSequence("cmd+w") } }, .needsForeground)
    XCTAssertEqual(code { try self.act(.type, nil) { $0.text = "x" } }, .needsForeground)
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertEqual(error { try self.act(.type, nil) { $0.text = "x" } }?.detail,
                   "Target's key window is another window, so keys would go there; retry with method foreground")
  }

  func testFocusIsRestoredWhenTheActionFails() throws {
    mac.stealFocusOnFocus = true
    mac.keyWindow = 8
    XCTAssertEqual(code { try self.act(.type, self.ref("field")) { $0.text = "hi" } }, .needsForeground)
    XCTAssertEqual(mac.front, 100, "the user's app is back in front")
  }

  func testUserClickPreservesSelectedFrontApp() throws {
    // The user clicked into the leased window during the action, so it stays in front.
    mac.onPost = { [unowned self] _ in
      self.mac.front = 200
      _ = self.leases.noteUserInput(window: 7, now: self.t0.addingTimeInterval(1), kind: "click")
    }
    XCTAssertEqual(code { try self.act(.type, nil) { $0.text = "abc" } }, .userActive)
    XCTAssertEqual(mac.front, 200)
    XCTAssertFalse(mac.log.contains("activate 100"))
  }

  func testUnknownKeyWindowIsRefusedBeforeFocusing() throws {
    mac.keyWindow = nil
    XCTAssertEqual(code { try self.act(.type, self.ref("field")) { $0.text = "x" } }, .needsForeground)
    XCTAssertFalse(mac.log.contains("focus field"), "nothing moved inside the app")
    XCTAssertEqual(error { try self.act(.type, self.ref("field")) { $0.text = "x" } }?.detail,
                   "Target does not say which window has keyboard focus, so keys could go elsewhere; retry with method foreground")
  }

  func testClearingTheLeaseStopsAnActionInFlight() throws {
    var n = 0
    mac.onPost = { [unowned self] _ in n += 1; if n == 2 { self.leases.clear("L") } }
    XCTAssertEqual(code { try self.act(.type, nil) { $0.text = "abcdef" } }, .notLeased)
  }

  func testAClientThatGoesAwayStopsTypingWithinAKey() throws {
    // The window's lease as a client on its own connection set it, and a long text on its way into the window.
    try leases.set(Lease(id: "L", agent: Agent(name: "clara", colour: "#0a0"), window: 7, expires: t0.addingTimeInterval(60)), client: "c1", now: t0)
    var downs = 0
    mac.onPost = { [unowned self] e in if case let .key(k) = e, k.down { downs += 1; if downs == 3 { _ = self.leases.clear(client: "c1") } } }
    var refusal: ScreenError?
    do { _ = try act(.type, nil) { $0.text = String(repeating: "a", count: 1210) } } catch { refusal = error as? ScreenError }
    XCTAssertEqual(refusal?.code, .notLeased)
    XCTAssertEqual(refusal?.extra["typed_chars"] as? Int, 3, "the key that was going down when the connection ended is the last")
    XCTAssertEqual(downs, 3)
    XCTAssertNil(leases.holder(ofWindow: 7), "and the client that went is not named as the window's holder")
  }

  func testForegroundLeaseCannotDriveAnotherAgentsWindow() throws {
    try leases.set(Lease(id: "F", agent: Agent(id: "doc", name: "Doc", colour: ""), window: nil, expires: t0.addingTimeInterval(60)))
    var a = ActRequest(op: .click, window: 7); a.lease = "F"; a.target = .point(CGPoint(x: 5, y: 5)); a.method = .foreground
    XCTAssertEqual(code { try self.runner.act(a) }, .notLeased)
  }

  func testKeysToTheProcess() throws {
    _ = try act(.keys, nil) { $0.keys = try! Keys.parseSequence("cmd+s") }
    XCTAssertEqual(mac.posted.count, 4)
  }

  func testKeysWorkInBackgroundWhenAnAttachedSheetIsKey() throws {
    mac.keyWindow = 99   // modal sheet attached to leased window 7
    mac.ownsFocused = true
    _ = try act(.keys, nil) { $0.keys = try! Keys.parseSequence("return") }
    _ = try act(.type, nil) { $0.text = "hi" }
    XCTAssertFalse(mac.posted.isEmpty)
  }

  func testForegroundAllowsAccessibilityOnlyOps() throws {
    try leases.set(Lease(id: "F", agent: Agent(id: "clara", name: "Clara", colour: ""), window: nil, expires: t0.addingTimeInterval(60)))
    let r = try act(.setValue, ref("field")) { $0.text = "/Users/example/.local"; $0.method = .foreground }
    XCTAssertEqual(r["method_used"] as? String, "ax")
    XCTAssertEqual(mac.values["field"], "/Users/example/.local")
    // Confirm with Return fallback works under foreground once raising makes the window key and the app names the field.
    mac.keyWindow = 8
    mac.focused = "field"
    let r2 = try act(.setValue, ref("field")) { $0.text = "/Users/example/.config"; $0.method = .foreground; $0.confirm = true }
    XCTAssertEqual(r2["confirmed"] as? String, "return")
    XCTAssertTrue(mac.log.contains("activate 200"))
    // If raise does not make the window key, Return is never posted to a sibling window.
    mac.posted.removeAll()
    mac.front = 100
    mac.keyWindow = 8
    mac.raiseTakesKey = false
    XCTAssertEqual(code { try self.act(.setValue, self.ref("field")) { $0.text = "/Users/example/.cache"; $0.method = .foreground; $0.confirm = true } }, .failed)
    XCTAssertTrue(mac.posted.isEmpty)
  }

  // MARK: acting on system chrome (the Dock and its flyouts)

  /// The Dock as the helper lists it: a chrome window whose items hang off the application, in no AX window.
  func dock() throws {
    mac.windows[20] = WindowInfo(id: 20, pid: 91, bundle: "com.apple.dock", app: "Dock", title: "Dock",
                                 frame: CGRect(x: 300, y: 900, width: 900, height: 82), systemChrome: true)
    mac.nodes["safari"] = NodeInfo(role: "AXDockItem", subrole: "AXApplicationDockItem", label: "Safari", actions: ["AXPress", "AXShowMenu"],
                                   frame: CGRect(x: 340, y: 910, width: 60, height: 60))
    try leases.set(Lease(id: "D", agent: Agent(name: "clara", colour: "#0a0"), window: 20, expires: t0.addingTimeInterval(60)))
  }
  func dockAct(_ op: ActOp, _ target: Target?, _ edit: (inout ActRequest) -> Void = { _ in }) throws -> JSON {
    var a = ActRequest(op: op, window: 20); a.lease = "D"; a.target = target; edit(&a)
    return try sentChecked(runner, mac, a)
  }
  func dockRef(_ e: String) -> Target {
    runner.refs.observe(20, size: mac.windows[20]!.frame.size)
    return .ref(runner.refs.ref(for: e, window: 20))
  }

  func testADockItemIsPressedByRefThroughAccessibility() throws {
    try dock()
    // Asked which window it is in, a Dock item names another of the Dock's windows: that says nothing about the ref.
    mac.elementWindows["safari"] = 21
    let r = try dockAct(.click, dockRef("safari"))
    XCTAssertEqual(r["method_used"] as? String, "ax")
    XCTAssertTrue(mac.log.contains("perform safari AXPress"))
    XCTAssertEqual((r["acted"] as? JSON)?["label"] as? String, "Safari")
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertEqual(mac.front, 100, "the user's app stays in front")
    // The same answer in an app window still means the ref is stale.
    mac.elementWindows["ok"] = 8
    XCTAssertEqual(code { try self.act(.click, self.ref("ok")) }, .staleRef)
  }

  func testAPointInTheDockPressesTheItemUnderIt() throws {
    try dock()
    mac.candidates = [(element: "safari", info: mac.nodes["safari"]!, selectable: false, focusable: false, window: nil)]
    let r = try dockAct(.click, .point(CGPoint(x: 70, y: 40)))
    XCTAssertEqual(r["method_used"] as? String, "ax")
    XCTAssertEqual(r["picked"] as? String, "dockItem \"Safari\"")
    XCTAssertTrue(mac.log.contains("perform safari AXPress"))
    XCTAssertTrue(mac.posted.isEmpty)
    // In an app window an element that cannot say its window is never pressed by point: the click goes as an event.
    mac.log = []
    mac.candidates = [(element: "ok", info: mac.nodes["ok"]!, selectable: false, focusable: false, window: nil)]
    XCTAssertEqual(try act(.click, .point(CGPoint(x: 60, y: 60)))["method_used"] as? String, "event")
    XCTAssertFalse(mac.log.contains("perform ok AXPress"))
  }

  /// The menu bar as the helper lists it: the window server's strip, with no accessibility tree of its own.
  func menuBar() throws {
    mac.windows[30] = WindowInfo(id: 30, pid: 439, bundle: "", app: "Window Server", title: "Menubar",
                                 frame: CGRect(x: 0, y: 0, width: 3008, height: 30), systemChrome: true)
    mac.chrome = [30, 20]
    try leases.set(Lease(id: "M", agent: Agent(name: "clara", colour: "#0a0"), window: 30, expires: t0.addingTimeInterval(60)))
  }
  func menuBarClick(_ edit: (inout ActRequest) -> Void = { _ in }) throws -> JSON {
    var a = ActRequest(op: .click, window: 30); a.lease = "M"; a.target = .point(CGPoint(x: 2811, y: 15)); edit(&a)
    return try sentChecked(runner, mac, a)
  }

  func testAClickOnTheMenuBarThatOpensAPanelChangedSomething() throws {
    try menuBar()
    // The menu bar's own pixels are the same before and after: only Control Center's window is new.
    mac.probes = [[1, 2, 3], [1, 2, 3]]
    mac.onPost = { [unowned self] e in if case .mouse(.up, _, _, _, _, _) = e { mac.chrome.insert(60765) } }
    let r = try menuBarClick()
    XCTAssertEqual(r["effect"] as? String, "changed")
    XCTAssertEqual(r["chrome_opened"] as? [Int], [60765])
    XCTAssertNil(r["chrome_closed"])
    // The next click closes it again.
    mac.probes = [[1, 2, 3], [1, 2, 3]]
    mac.onPost = { [unowned self] e in if case .mouse(.up, _, _, _, _, _) = e { mac.chrome.remove(60765) } }
    let closed = try menuBarClick()
    XCTAssertEqual(closed["effect"] as? String, "changed")
    XCTAssertEqual(closed["chrome_closed"] as? [Int], [60765])
  }

  func testAPanelThatAnimatesInIsStillSeen() throws {
    try menuBar()
    mac.probes = [[1, 2, 3], [1, 2, 3]]
    var pauses = 0
    mac.onPost = { [unowned self] e in if case .mouse(.up, _, _, _, _, _) = e { pauses = 0; mac.onPause = { pauses += 1; if pauses == 4 { self.mac.chrome.insert(60765) } } } }
    XCTAssertEqual(try menuBarClick()["effect"] as? String, "changed")
  }

  func testAClickOnSystemChromeThatOpensNothingKeepsItsOwnVerdict() throws {
    try menuBar()
    mac.probes = [[1, 2, 3], [1, 2, 3]]
    let r = try menuBarClick()
    XCTAssertNotEqual(r["effect"] as? String, "changed")
    XCTAssertNil(r["chrome_opened"]); XCTAssertNil(r["chrome_closed"])
    // A click by ref in an app window never reads system chrome: a panel opening by chance says nothing about it.
    // (A click by point does: Round2Tests, a context menu is a window above the app layer.)
    mac.onPress = { [unowned self] _ in mac.chrome.insert(777) }
    let app = try act(.click, ref("ok"))
    XCTAssertNil(app["chrome_opened"])
    XCTAssertNotEqual(app["effect"] as? String, "changed")
  }

  func testPressingAStatusItemByRefReportsThePanelItOpened() throws {
    try menuBar()
    mac.nodes["cc"] = NodeInfo(role: "AXMenuBarItem", subrole: "AXMenuExtra", label: "Control Center", actions: ["AXPress", "AXShowMenu"],
                               frame: CGRect(x: 2800, y: 0, width: 22, height: 30))
    mac.onPress = { [unowned self] e in if e == "cc" { mac.chrome.insert(60765) } }
    runner.refs.observe(30, size: mac.windows[30]!.frame.size)
    var a = ActRequest(op: .click, window: 30); a.lease = "M"; a.target = .ref(runner.refs.ref(for: "cc", window: 30))
    let r = try runner.act(a)
    XCTAssertEqual(r["method_used"] as? String, "ax")
    XCTAssertEqual(r["effect"] as? String, "changed")
    XCTAssertEqual(r["chrome_opened"] as? [Int], [60765])
  }

  func testAForegroundClickInTheDockNeverTriesToActivateOrRaiseIt() throws {
    try dock()
    try leases.set(Lease(id: "F", agent: Agent(name: "clara", colour: ""), window: nil, expires: t0.addingTimeInterval(60)))
    // An app window lies under the Dock at that point; the Dock is over it all the same.
    mac.windows[7] = WindowInfo(id: 7, pid: 200, bundle: "com.example.target", app: "Target", frame: CGRect(x: 0, y: 0, width: 1512, height: 982))
    let r = try dockAct(.click, .point(CGPoint(x: 70, y: 40))) { $0.method = .foreground }
    XCTAssertEqual(r["method_used"] as? String, "foreground")
    XCTAssertEqual(r["took_focus"] as? Bool, false)
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("activate") || $0.hasPrefix("raise") })
    XCTAssertTrue(mac.log.contains("fg-event"))
    XCTAssertEqual(mac.front, 100)
  }

  func testSystemChromeOffRefusesAChromeWindowAndLeavesAppWindowsAlone() throws {
    try dock()
    let e: ScreenError? = { do { _ = try self.dockAct(.click, self.dockRef("safari")) { $0.systemChrome = false }; return nil } catch { return error as? ScreenError } }()
    XCTAssertEqual(e?.code, .noWindow)
    XCTAssertEqual(e?.retryable, true, "nothing was sent")
    XCTAssertFalse(mac.log.contains("perform safari AXPress"))
    XCTAssertEqual(try act(.click, ref("ok")) { $0.systemChrome = false }["method_used"] as? String, "ax")
  }

  func testAHiddenAppsChromeStaysHidden() throws {
    try dock()
    mac.windows[30] = WindowInfo(id: 30, pid: 95, bundle: "com.1password.1password", app: "1Password", frame: CGRect(x: 1200, y: 0, width: 28, height: 24), systemChrome: true)
    try leases.set(Lease(id: "P", agent: Agent(name: "clara", colour: "#0a0"), window: 30, expires: t0.addingTimeInterval(60)))
    XCTAssertEqual(code { var a = ActRequest(op: .click, window: 30); a.lease = "P"; a.target = .point(CGPoint(x: 5, y: 5)); return try self.runner.act(a) }, .hiddenApp)
  }

  // MARK: confirm on steppers and combo boxes

  func testConfirmSubmitsASteppersAndAComboBoxesValue() throws {
    mac.nodes["stepper"] = NodeInfo(role: "AXIncrementor", value: "1", actions: ["AXIncrement", "AXDecrement", "AXConfirm"], frame: CGRect(x: 150, y: 240, width: 20, height: 24))
    mac.nodes["combo"] = NodeInfo(role: "AXComboBox", value: "", actions: ["AXConfirm"], frame: CGRect(x: 150, y: 280, width: 200, height: 24))
    let r = try act(.setValue, ref("stepper")) { $0.text = "5"; $0.confirm = true }
    XCTAssertEqual(r["confirmed"] as? String, "ax_confirm")
    XCTAssertEqual(mac.values["stepper"], "5")
    XCTAssertTrue(mac.log.contains("perform stepper AXConfirm"))
    let c = try act(.setValue, ref("combo")) { $0.text = "Helvetica"; $0.confirm = true }
    XCTAssertEqual(c["confirmed"] as? String, "ax_confirm")
    XCTAssertTrue(mac.posted.isEmpty, "both went through accessibility alone")
    // Anything that holds no committed value is still refused, before anything is written.
    mac.log = []
    XCTAssertEqual(code { try self.act(.setValue, self.ref("ok")) { $0.text = "5"; $0.confirm = true } }, .badRequest)
    mac.nodes["slider"] = NodeInfo(role: "AXSlider", value: "0.5", frame: CGRect(x: 150, y: 320, width: 200, height: 24))
    XCTAssertEqual(code { try self.act(.setValue, self.ref("slider")) { $0.text = "1"; $0.confirm = true } }, .badRequest)
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("set ") })
  }

  func testAStepperThatReadsItsNumberBackDifferentlyStillConfirms() throws {
    mac.nodes["stepper"] = NodeInfo(role: "AXIncrementor", value: "1", actions: ["AXConfirm"], frame: CGRect(x: 150, y: 240, width: 20, height: 24))
    mac.ignoreSetValue = true
    mac.values["stepper"] = "5.0"   // what the app shows for the 5 it was given
    XCTAssertEqual(try act(.setValue, ref("stepper")) { $0.text = "5"; $0.confirm = true }["confirmed"] as? String, "ax_confirm")
    mac.values["stepper"] = "4"
    XCTAssertEqual(code { try self.act(.setValue, self.ref("stepper")) { $0.text = "5"; $0.confirm = true } }, .failed, "another number was not accepted")
    XCTAssertTrue(Runner<FakeMac>.sameValue("5", "5.0", role: "AXIncrementor"))
    XCTAssertFalse(Runner<FakeMac>.sameValue("5", "5.0", role: "AXTextField"), "text is compared as text")
  }

  func testConfirmWithoutAXConfirmInANonKeyWindowNeedsTheForeground() throws {
    func refusal(_ f: () throws -> Any) -> ScreenError? { do { _ = try f(); return nil } catch { return error as? ScreenError } }
    mac.nodes["stepper"] = NodeInfo(role: "AXIncrementor", value: "1", actions: ["AXIncrement"], frame: CGRect(x: 150, y: 240, width: 20, height: 24))
    mac.keyWindow = 8   // a sibling window has the keyboard, so Return would go there
    // No AXConfirm at all: refused before anything is written, so the same call can be sent again.
    let before = refusal { try self.act(.setValue, self.ref("stepper")) { $0.text = "5"; $0.confirm = true } }
    XCTAssertEqual(before?.code, .needsForeground)
    XCTAssertEqual(before?.retryable, true)
    XCTAssertEqual(before?.extra["input_sent"] as? Bool, false)
    XCTAssertNil(mac.values["stepper"], "nothing was written")
    XCTAssertTrue(mac.posted.isEmpty)
    // AXConfirm offered but certainly refused: the value is written, Return cannot go to this window, and the
    // refusal is needs_foreground (never a generic failure), safe to send again since the same value is rewritten.
    mac.nodes["stepper"]!.actions = ["AXConfirm"]
    mac.performResults["AXConfirm"] = .unsupported("refused")
    let after = refusal { try self.act(.setValue, self.ref("stepper")) { $0.text = "5"; $0.confirm = true } }
    XCTAssertEqual(after?.code, .needsForeground)
    XCTAssertEqual(after?.retryable, true)
    XCTAssertEqual(after?.extra["input_sent"] as? Bool, true, "the value went in, and the same call may still go again")
    XCTAssertTrue(after?.detail.hasPrefix("nothing was submitted") == true)
    XCTAssertEqual(mac.values["stepper"], "5")
    XCTAssertTrue(mac.posted.isEmpty, "Return never went to the sibling window")
    // A sibling dialog holding the keyboard is still named.
    let dialog = WindowInfo(id: 8, pid: 200, bundle: "com.example.target", app: "Target", title: "Save changes?", frame: CGRect(x: 200, y: 200, width: 300, height: 120))
    mac.blockerList = [Blocker(window: dialog, modal: true)]
    let blocked = refusal { try self.act(.setValue, self.ref("stepper")) { $0.text = "6"; $0.confirm = true } }
    XCTAssertEqual(blocked?.code, .needsForeground)
    XCTAssertEqual((blocked?.extra["blocked_by"] as? JSON)?["window"] as? Int, 8)
    // In the foreground the same call goes through with Return.
    mac.blockerList = []
    try leases.set(Lease(id: "F", agent: Agent(name: "clara", colour: ""), window: nil, expires: t0.addingTimeInterval(60)))
    mac.focused = "stepper"
    let r = try act(.setValue, ref("stepper")) { $0.text = "5"; $0.confirm = true; $0.method = .foreground }
    XCTAssertEqual(r["confirmed"] as? String, "return")
  }

  func testASubmitSaysTheTitleItsWindowHadWhenTheConfirmWentOut() throws {
    mac.windows[7]!.title = "Draft"
    mac.nodes["field"]!.actions = ["AXConfirm"]
    // The write changes the title, as a document does when it marks itself edited, and the confirm changes nothing.
    mac.onPause = { [unowned self] in if mac.values["field"] == "Harbour" { mac.windows[7]!.title = "Draft (edited)" } }
    let written = try act(.setValue, ref("field")) { $0.text = "Harbour"; $0.confirm = true }
    XCTAssertEqual(written["confirmed"] as? String, "ax_confirm")
    XCTAssertEqual(written["title_at_confirm"] as? String, "Draft (edited)", "read after the write, not before the act")
    XCTAssertEqual(written["window_title"] as? String, "Draft (edited)", "the act changed the title, which alone does not say that the confirm did")
    // The confirm changes it: the title at the confirm is the one from before, and the new one is beside it.
    mac.onPause = nil
    mac.onPerform = { [unowned self] _ in mac.windows[7]!.title = "Sent" }
    let taken = try act(.setValue, ref("field")) { $0.text = "Quay"; $0.confirm = true }
    XCTAssertEqual(taken["title_at_confirm"] as? String, "Draft (edited)")
    XCTAssertEqual(taken["window_title"] as? String, "Sent")
    // A field with no confirm action is sent Return, and the title is the one Return went out under.
    mac.onPerform = nil
    mac.nodes["field"]!.actions = []
    mac.focused = "field"
    mac.onPost = { [unowned self] _ in mac.windows[7]!.title = "Results" }
    let keyed = try act(.setValue, ref("field")) { $0.text = "Pier"; $0.confirm = true }
    XCTAssertEqual(keyed["confirmed"] as? String, "return")
    XCTAssertEqual(keyed["title_at_confirm"] as? String, "Sent")
    XCTAssertEqual(keyed["window_title"] as? String, "Results")
    // A write that confirms nothing has no such title to say.
    mac.onPost = nil
    XCTAssertNil(try act(.setValue, ref("field")) { $0.text = "Mole" }["title_at_confirm"])
  }

  func testTypedTextRefusedAtConfirmIsNotOfferedForResending() throws {
    mac.nodes["field"]!.actions = ["AXConfirm"]
    mac.performResults["AXConfirm"] = .unsupported("refused")
    var keys = 0
    // The key window moves to a sibling once the text is typed, so only the confirmation is refused.
    mac.onPost = { [unowned self] _ in keys += 1; if keys == 4 { self.mac.keyWindow = 8 } }
    do {
      _ = try act(.type, ref("field")) { $0.text = "hi"; $0.confirm = true }
      XCTFail("confirm should be refused")
    } catch let e as ScreenError {
      XCTAssertEqual(e.code, .failed)
      XCTAssertEqual(e.extra["reason"] as? String, "focus_changed")
      XCTAssertEqual(e.retryable, false, "the text went in: sending it again would type it twice")
    }
  }

  func testForegroundSkipsRedundantActivationWhenAlreadyFrontmost() throws {
    try leases.set(Lease(id: "F", agent: Agent(id: "clara", name: "Clara", colour: ""), window: nil, expires: t0.addingTimeInterval(60)))
    mac.front = 200
    mac.keyWindow = 7
    _ = try act(.keys, nil) { $0.keys = try! Keys.parseSequence("return"); $0.method = .foreground }
    XCTAssertFalse(mac.log.contains("activate 200"))
    XCTAssertFalse(mac.log.contains("raise 7"))
  }

  func testSelectOnOutlineCellSelectsEnclosingRow() throws {
    mac.nodes["row"] = NodeInfo(role: "AXRow", label: "", actions: [], frame: CGRect(x: 10, y: 10, width: 100, height: 20))
    mac.nodes["cell"] = NodeInfo(role: "AXCell", label: "Swift", actions: ["AXOpen"], frame: CGRect(x: 10, y: 10, width: 100, height: 20))
    mac.parents["cell"] = "row"
    mac.states["row"] = AXState(selected: false)
    mac.states["cell"] = AXState(selected: false)   // cell reports selected:false even when its row becomes selected
    mac.elementAttrResults["cell"] = .failed("AXError -25200")
    let r = try act(.action, ref("cell")) { $0.action = "select" }
    XCTAssertEqual(r["effect"] as? String, "changed")
    XCTAssertEqual(mac.states["row"]?.selected, true)
    // Repeating select is idempotent (no_effect) when row is already selected.
    let r2 = try act(.action, ref("cell")) { $0.action = "select" }
    XCTAssertEqual(r2["effect"] as? String, "no_effect")
  }

  // MARK: blocked input and bringing a window forward

  func bambuAlert(modal: Bool = true, id: UInt32 = 57729, frame: CGRect = CGRect(x: 200, y: 200, width: 300, height: 120)) -> Blocker {
    Blocker(window: WindowInfo(id: id, pid: 200, bundle: "com.example.target", app: "Target", title: "New version of Target", frame: frame), modal: modal)
  }

  func testAClickBehindAModalAlertNamesTheAlert() throws {
    mac.blockerList = [bambuAlert()]
    mac.probes = [[0, 0, 0], [0, 0, 0]]
    let r = try act(.click, .point(CGPoint(x: 50, y: 50))) { $0.method = .event }
    XCTAssertEqual(r["effect"] as? String, "no_effect")
    let b = r["blocked_by"] as? JSON
    XCTAssertEqual(b?["window"] as? Int, 57729)
    XCTAssertEqual(b?["title"] as? String, "New version of Target")
    XCTAssertEqual(b?["app"] as? String, "Target")
  }

  func testKeysBehindAModalAlertNameItEvenWhenSomethingChanged() throws {
    mac.blockerList = [bambuAlert()]
    let r = try act(.keys, nil) { $0.keys = try! Keys.parseSequence("cmd+i"); $0.method = .event }
    XCTAssertEqual((r["blocked_by"] as? JSON)?["window"] as? Int, 57729)
  }

  func testAWindowTheClickOpenedIsNotBlamedAndNoBlockersMeansNoField() throws {
    mac.onPress = { _ in self.mac.blockerList = [self.bambuAlert(id: 57773)] }   // the Open… button opened a panel
    let r = try act(.click, ref("ok"))
    XCTAssertNil(r["blocked_by"])
    mac.blockerList = []
    mac.onPress = nil
    XCTAssertNil(try act(.click, ref("ok"))["blocked_by"])
  }

  func testAccessibilityWritesDoNotLookForBlockers() throws {
    mac.blockerList = [bambuAlert()]
    _ = try act(.setValue, ref("field")) { $0.text = "x" }
    XCTAssertFalse(mac.log.contains("blockers?"))
  }

  func testBackgroundKeysRefusedForAModalKeyWindowSayWhichWindow() throws {
    mac.keyWindow = 57729
    mac.blockerList = [bambuAlert()]
    let e = error { try self.act(.keys, nil) { $0.keys = try! Keys.parseSequence("return") } }
    XCTAssertEqual(e?.code, .needsForeground)
    XCTAssertEqual((e?.extra["blocked_by"] as? JSON)?["window"] as? Int, 57729)
    XCTAssertTrue(e?.detail.contains("window 57729 \"New version of Target\"") == true, e?.detail ?? "")
    XCTAssertTrue(mac.posted.isEmpty)
  }

  func error(_ f: () throws -> Any) -> ScreenError? {
    do { _ = try f(); return nil } catch { return error as? ScreenError }
  }

  func foregroundLease() throws {
    try leases.set(Lease(id: "L", agent: Agent(name: "clara", colour: "#0a0"), window: nil, expires: t0.addingTimeInterval(60)))
  }

  func testForegroundBringsACoveredWindowForwardAndSaysFocusMoved() throws {
    try foregroundLease()
    // The focus read says the target's app is in front, but another app's window covers the target (Clara over Bambu).
    mac.front = 200; mac.keyWindow = 7; mac.inFront = [46334]
    mac.onPause = { if self.mac.log.last == "raise 7" { self.mac.inFront = [] } }
    let r = try act(.click, .point(CGPoint(x: 50, y: 50))) { $0.method = .foreground }
    XCTAssertTrue(mac.log.contains("activate 200") && mac.log.contains("raise 7"), "\(mac.log)")
    XCTAssertEqual(r["took_focus"] as? Bool, false, "focus was already on the target's app; only its window came up")
  }

  func testForegroundReportsTookFocusWhenFocusMoved() throws {
    try foregroundLease()
    mac.front = 100; mac.keyWindow = 8
    let r = try act(.click, .point(CGPoint(x: 50, y: 50))) { $0.method = .foreground }
    XCTAssertEqual(r["took_focus"] as? Bool, true)
    XCTAssertEqual(mac.posted.count, 3, "move, down, up")
  }

  func testForegroundNeverSendsWhenTheAppDoesNotComeForward() throws {
    try foregroundLease()
    mac.front = 100; mac.activateWorks = false
    let e = error { try self.act(.click, .point(CGPoint(x: 50, y: 50))) { $0.method = .foreground } }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.retryable, true, "nothing reached the app")
    XCTAssertTrue(mac.posted.isEmpty, "no click lands in whatever app is in front instead")
    XCTAssertEqual(mac.log.filter { $0 == "activate 200" }.count, 2, "asked twice before giving up")
  }

  func testForegroundMatchesTheProcessNotTheBundle() throws {
    try foregroundLease()
    // Another process of the same app (Bambu Studio runs several) is in front.
    mac.windows[8] = WindowInfo(id: 8, pid: 300, bundle: "com.example.target", app: "Target", frame: CGRect(x: 0, y: 0, width: 50, height: 50))
    mac.front = 300; mac.keyWindow = 7
    let r = try act(.keys, nil) { $0.keys = try! Keys.parseSequence("return"); $0.method = .foreground }
    XCTAssertTrue(mac.log.contains("activate 200"))
    XCTAssertEqual(r["took_focus"] as? Bool, true)
  }

  func openPanelLease() throws -> ActRequest {
    try foregroundLease()
    // Bambu Studio is the focused app; its Open panel's window belongs to AppKit's service process.
    mac.windows[57773] = WindowInfo(id: 57773, pid: 30442, bundle: Stacking.openSavePanelBundle, app: "Open and Save Panel Service",
                                    title: "Open", frame: CGRect(x: 100, y: 100, width: 600, height: 400))
    try leases.set(Lease(id: "P", agent: Agent(name: "clara", colour: "#0a0"), window: 57773, expires: t0.addingTimeInterval(60)))
    var a = ActRequest(op: .keys, window: 57773); a.lease = "P"; a.keys = try Keys.parseSequence("cmd+shift+g"); a.method = .foreground
    return a
  }

  func testPanelSiblingCannotTakeFirstKeyOrShortType() throws {
    var a = try openPanelLease()
    mac.keyboardPid = 30442
    mac.keyWindow = 57774
    mac.raiseTakesKey = false
    mac.activateWorks = false
    a.keys = try Keys.parseSequence("return")
    XCTAssertEqual(error { try self.runner.act(a) }?.code, .failed)
    a.op = .type
    a.keys = []
    a.text = "sample"
    XCTAssertEqual(error { try self.runner.act(a) }?.code, .failed)
    XCTAssertTrue(mac.posted.isEmpty)
  }

  /// The refusal names its reason: the keys would go to another window, as `key_window` says wherever it comes.
  func testAPanelWhoseSiblingKeepsTheKeyboardSaysKeyWindow() throws {
    var a = try openPanelLease()
    mac.keyboardPid = 30442
    mac.keyWindow = 57774
    mac.raiseTakesKey = false
    mac.activateWorks = false
    a.op = .type
    a.keys = []
    a.text = "sample"
    let e = error { try self.runner.act(a) }
    XCTAssertEqual(e?.detail, "window 57774 still has the keyboard instead of panel 57773. Nothing was sent")
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.retryable, true)
    XCTAssertEqual(e?.extra["reason"] as? String, "key_window")
    XCTAssertTrue(mac.posted.isEmpty)
  }

  func testPanelConfirmAcknowledgementAloneLeavesSubmissionUnknown() throws {
    var a = try openPanelLease()
    a.op = .setValue
    a.method = .auto
    a.keys = []
    a.text = "sample"
    a.confirm = true
    mac.nodes["field"]!.actions = ["AXConfirm"]
    runner.refs.observe(a.window, size: mac.windows[a.window]!.frame.size)
    a.target = .ref(runner.refs.ref(for: "field", window: a.window))
    let reply = try runner.act(a)
    XCTAssertEqual(reply["confirmed"] as? String, "ax_confirm")
    XCTAssertEqual(reply["effect"] as? String, "unknown")
    XCTAssertEqual(mac.log.filter { $0 == "perform field AXConfirm" }.count, 1)
    XCTAssertTrue(mac.posted.isEmpty)
  }

  func testForegroundKeysToAnOpenPanelThatHasTheKeyboard() throws {
    let a = try openPanelLease()
    mac.front = 18016; mac.keyboardPid = 30442; mac.keyWindow = a.window; mac.activateWorks = false
    let r = try runner.act(a)
    XCTAssertEqual(r["method_used"] as? String, "foreground")
    XCTAssertFalse(mac.log.contains("activate 30442"), "on top already: nothing to bring forward")
    XCTAssertFalse(mac.posted.isEmpty)
    // Covered by another app's window that never moves: refused, nothing sent.
    mac.posted.removeAll(); mac.inFront = [46334]
    let e = error { try self.runner.act(a) }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertTrue(mac.posted.isEmpty)
  }

  /// Review repro PANEL_ON_OTHER_DISPLAY: the panel is uncovered, but the user's app on another display has the keyboard.
  func testForegroundKeysNeverGoToAnOpenPanelWithoutTheKeyboard() throws {
    var a = try openPanelLease()
    mac.front = 100; mac.keyWindow = 7; mac.activateWorks = false
    let e = error { try self.runner.act(a) }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.retryable, true)
    XCTAssertTrue(e?.detail.contains("does not have the keyboard") == true, e?.detail ?? "")
    XCTAssertTrue(e?.detail.hasSuffix("nothing was sent. Click in it with method foreground first") == true, e?.detail ?? "")
    XCTAssertTrue(mac.posted.isEmpty, "no keys sprayed into the app in front")
    a.op = .type; a.text = "~/Downloads"; a.keys = []
    XCTAssertEqual(error { try self.runner.act(a) }?.code, .failed)
    XCTAssertTrue(mac.posted.isEmpty)
    // A click needs only the panel uncovered: it lands there and brings it the keyboard.
    var click = ActRequest(op: .click, window: 57773); click.lease = "P"; click.target = .point(CGPoint(x: 40, y: 40)); click.method = .foreground
    _ = try runner.act(click)
    XCTAssertFalse(mac.posted.isEmpty)
  }

  /// Review repro FOREGROUND_WRONG_KEY_WINDOW: the app comes forward but a sibling window stays key.
  func testForegroundKeysNeverGoToASiblingThatStayedKey() throws {
    try foregroundLease()
    mac.front = 200; mac.keyWindow = 8; mac.raiseTakesKey = false
    let e = error { try self.act(.keys, nil) { $0.keys = try! Keys.parseSequence("cmd+w"); $0.method = .foreground } }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.retryable, true)
    XCTAssertTrue(e?.detail.contains("window 8 of Target stayed the key window") == true, e?.detail ?? "")
    XCTAssertTrue(mac.posted.isEmpty, "cmd+w never reaches the sibling")
    XCTAssertTrue(mac.log.contains("activate 200") && mac.log.contains("raise 7"))
    // A modal sibling holding the keyboard is named.
    mac.blockerList = [bambuAlert(id: 8)]
    XCTAssertEqual((error { try self.act(.keys, nil) { $0.keys = try! Keys.parseSequence("return"); $0.method = .foreground } }?.extra["blocked_by"] as? JSON)?["window"] as? Int, 8)
    // A pointer click does not need the key window: its point decides where it lands.
    _ = try act(.click, .point(CGPoint(x: 50, y: 50))) { $0.method = .foreground }
    XCTAssertFalse(mac.posted.isEmpty)
    // Once raising makes the window key, the keys go.
    mac.posted.removeAll(); mac.raiseTakesKey = true; mac.blockerList = []
    _ = try act(.keys, nil) { $0.keys = try! Keys.parseSequence("cmd+w"); $0.method = .foreground }
    XCTAssertFalse(mac.posted.isEmpty)
  }

  /// Review repro PALETTE_WITH_CORRECT_KEY_WINDOW: keys into the key target window are not blamed on a palette over it.
  func testKeysToTheKeyWindowAreNotBlamedOnAPalette() throws {
    mac.front = 100; mac.keyWindow = 7
    mac.blockerList = [Blocker(window: WindowInfo(id: 8, pid: 200, bundle: "com.example.target", app: "Target", title: "Tools",
                                                  frame: CGRect(x: 120, y: 120, width: 200, height: 300)), modal: false)]
    let r = try act(.keys, nil) { $0.keys = try! Keys.parseSequence("cmd+i"); $0.method = .event }
    XCTAssertNil(r["blocked_by"])
    // A point click inside the palette with no effect is blamed on it; one beside it is not.
    mac.probes = [[0, 0, 0], [0, 0, 0]]
    XCTAssertEqual((try act(.click, .point(CGPoint(x: 50, y: 50))) { $0.method = .event }["blocked_by"] as? JSON)?["title"] as? String, "Tools")
    mac.probes = [[0, 0, 0], [0, 0, 0]]
    XCTAssertNil(try act(.click, .point(CGPoint(x: 500, y: 300))) { $0.method = .event }["blocked_by"])
  }

  func testForegroundBlockedByAnOpenPanelOverThePointSaysSo() throws {
    try foregroundLease()
    mac.front = 200; mac.keyWindow = 7
    let panel = WindowInfo(id: 57773, pid: 30442, bundle: Stacking.openSavePanelBundle, app: "Open and Save Panel Service", title: "Open",
                           frame: CGRect(x: 100, y: 100, width: 600, height: 400))
    mac.windows[57773] = panel
    mac.blockerList = [Blocker(window: panel, modal: false)]
    let e = error { try self.act(.click, .point(CGPoint(x: 50, y: 50))) { $0.method = .foreground } }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual((e?.extra["blocked_by"] as? JSON)?["window"] as? Int, 57773)
    XCTAssertTrue(mac.posted.isEmpty)
  }


  // MARK: cursor target, window focus, and a click that closes its window

  func testActionsWithNoPointGiveTheCursorNoTarget() throws {
    _ = try act(.keys, nil) { $0.keys = try! Keys.parseSequence("return") }
    _ = try act(.type, nil) { $0.text = "a" }
    _ = try act(.click, .point(CGPoint(x: 50, y: 60))) { $0.method = .event }
    XCTAssertEqual(mac.glides, [nil, nil, CGPoint(x: 150, y: 160)], "typing and keys park the cursor; only a point moves it")
  }

  func testFocusWithoutATargetIsRefusedInTheBackground() throws {
    for method in [InputMethod.auto, .ax, .event] {
      let e = error { try self.act(.focus, nil) { $0.method = method } }
      XCTAssertEqual(e?.code, .badRequest, "\(method)")
      XCTAssertEqual(e?.retryable, true)
    }
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("activate") || $0.hasPrefix("raise") || $0.hasPrefix("glide") }, "\(mac.log)")
    XCTAssertEqual(mac.front, 100)
    // The wire refuses it too, and still takes focus on a ref or with method foreground.
    XCTAssertThrowsError(try ActRequest.parse(Request(["act": "focus", "window": 7]))) { XCTAssertEqual(($0 as? ScreenError)?.code, .badRequest) }
    XCTAssertThrowsError(try ActRequest.parse(Request(["act": "focus", "window": 7, "method": "auto"])))
    XCTAssertNoThrow(try ActRequest.parse(Request(["act": "focus", "window": 7, "method": "foreground"])))
    XCTAssertNoThrow(try ActRequest.parse(Request(["act": "focus", "window": 7, "target": ["ref": "e1"]])))
    // Foreground without the foreground lease is refused as any foreground act is.
    XCTAssertEqual(code { try self.act(.focus, nil) { $0.method = .foreground } }, .notLeased)
  }

  func testForegroundFocusWithoutATargetBringsTheWindowForward() throws {
    try foregroundLease()
    mac.front = 100; mac.keyWindow = 8
    let r = try act(.focus, nil) { $0.method = .foreground }
    XCTAssertEqual(r["method_used"] as? String, "foreground")
    XCTAssertEqual(r["took_focus"] as? Bool, true)
    XCTAssertEqual(r["effect"] as? String, "changed")
    XCTAssertTrue(mac.log.contains("activate 200") && mac.log.contains("raise 7"), "\(mac.log)")
    XCTAssertEqual(mac.front, 200, "it stays in front: nothing is restored")
    XCTAssertEqual(mac.keyWindow, 7)
    XCTAssertTrue(mac.posted.isEmpty, "no input follows")
    XCTAssertFalse(mac.log.contains("warp"))
    // Already in front: nothing to do.
    mac.log = []
    let again = try act(.focus, nil) { $0.method = .foreground }
    XCTAssertEqual(again["effect"] as? String, "no_effect")
    XCTAssertEqual(again["took_focus"] as? Bool, false)
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("activate") || $0.hasPrefix("raise") })
    // Its app in front with a sibling window key: the window comes up without focus changing apps.
    mac.keyWindow = 8
    let sibling = try act(.focus, nil) { $0.method = .foreground }
    XCTAssertEqual(sibling["took_focus"] as? Bool, false)
    XCTAssertEqual(sibling["effect"] as? String, "changed")
  }

  func testFocusOnARefStillFocusesTheElement() throws {
    let r = try act(.focus, ref("field"))
    XCTAssertEqual(r["method_used"] as? String, "ax")
    XCTAssertTrue(mac.log.contains("focus field"))
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("raise") })
    try foregroundLease()
    let fg = try act(.focus, ref("field")) { $0.method = .foreground }
    XCTAssertEqual(fg["method_used"] as? String, "ax", "a ref keeps the element focus under any method")
  }

  func testAClickThatClosesItsWindowReportsChanged() throws {
    // A popover's item or an alert's button: the window is gone by the time the effect is read.
    mac.probes = [[UInt8](repeating: 10, count: 64)]
    mac.onPost = { if case .mouse(.up, _, _, _, _, _) = $0 { self.mac.windows[7] = nil } }
    let r = try act(.click, .point(CGPoint(x: 50, y: 50))) { $0.method = .event }
    XCTAssertEqual(r["effect"] as? String, "changed")
    // Still there and unchanged: no effect, as before.
    setUp()
    mac.probes = [[UInt8](repeating: 10, count: 64), [UInt8](repeating: 10, count: 64)]
    let same = try act(.click, .point(CGPoint(x: 50, y: 50))) { $0.method = .event }
    XCTAssertEqual(same["effect"] as? String, "no_effect")
  }
}


// MARK: ref identity, per-app lock, delivery reporting, password fields, fallbacks

final class SafetyTests: XCTestCase {
  var mac: FakeMac!
  var leases: LeaseTable!
  var runner: Runner<FakeMac>!
  var refNow: Date!
  let t0 = Date(timeIntervalSince1970: 2_000_000)

  override func setUp() {
    mac = FakeMac()
    mac.windows[7] = WindowInfo(id: 7, pid: 200, bundle: "com.example.target", app: "Target", title: "Inbox", frame: CGRect(x: 100, y: 100, width: 600, height: 400))
    mac.nodes["ok"] = NodeInfo(role: "AXButton", label: "OK", actions: ["AXPress", "AXShowMenu"], frame: CGRect(x: 150, y: 150, width: 60, height: 30))
    mac.nodes["field"] = NodeInfo(role: "AXTextField", value: "", frame: CGRect(x: 150, y: 200, width: 200, height: 24))
    leases = LeaseTable()
    refNow = t0
    let refs = RefTable<String>(now: { [unowned self] in refNow })
    runner = Runner(platform: mac, leases: leases, refs: refs)
    runner.now = { [unowned self] in self.t0 }
    runner.spawn = { _ in }
    try! leases.set(Lease(id: "L", agent: Agent(name: "clara", colour: "#0a0"), window: 7, expires: t0.addingTimeInterval(600)))
  }

  func act(_ op: ActOp, _ target: Target?, window: UInt32 = 7, lease: String = "L", _ edit: (inout ActRequest) -> Void = { _ in }) throws -> JSON {
    var a = ActRequest(op: op, window: window); a.lease = lease; a.target = target; edit(&a)
    return try sentChecked(runner, mac, a)
  }
  /// A ref as an ax_tree read gives it: with the role and label the agent saw.
  func ref(_ e: String, window: UInt32 = 7) -> Target {
    runner.refs.observe(window, size: mac.windows[window]!.frame.size)
    return .ref(runner.refs.ref(for: e, window: window, info: mac.nodes[e]))
  }
  func error(_ f: () throws -> Any) -> ScreenError? {
    do { _ = try f(); return nil } catch { return error as? ScreenError }
  }

  // 1. staleness and live identity

  func testARefOlderThanAMinuteIsRefusedBeforeAnythingIsSent() {
    let t = ref("ok")
    refNow = t0.addingTimeInterval(61)
    let e = error { try self.act(.click, t) }
    XCTAssertEqual(e?.code, .staleRef)
    XCTAssertTrue(e?.detail.contains("61 s ago") == true, e?.detail ?? "")
    XCTAssertEqual(e?.retryable, true)
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("perform") })
    refNow = t0.addingTimeInterval(62)
    _ = ref("ok")   // a fresh read renews the same ref
    XCTAssertNoThrow(try act(.click, t))
  }

  func testARefWhoseLabelOrRoleChangedIsDroppedAndNamed() {
    let t = ref("ok")
    mac.nodes["ok"]!.label = "Delete"
    let e = error { try self.act(.click, t) }
    XCTAssertEqual(e?.code, .staleRef)
    XCTAssertTrue(e?.detail.contains("\"OK\"") == true && e?.detail.contains("\"Delete\"") == true, e?.detail ?? "")
    XCTAssertFalse(mac.log.contains("perform ok AXPress"), "the element that took its place is never pressed")
    mac.nodes["ok"]!.label = "OK"
    XCTAssertTrue(error { try self.act(.click, t) }?.detail.contains("not in window") == true, "the ref was dropped")

    let f = ref("field")
    mac.nodes["field"]!.role = "AXButton"
    let r = error { try self.act(.type, f) { $0.text = "x" } }
    XCTAssertEqual(r?.code, .staleRef)
    XCTAssertTrue(r?.detail.contains("textField") == true && r?.detail.contains("button") == true, r?.detail ?? "")
    XCTAssertTrue(mac.posted.isEmpty)
  }

  func testARefReadWithoutIdentityStillWorks() throws {
    runner.refs.observe(7, size: mac.windows[7]!.frame.size)
    let t = Target.ref(runner.refs.ref(for: "ok", window: 7))
    mac.nodes["ok"]!.label = "Renamed"
    XCTAssertNoThrow(try act(.click, t), "nothing recorded, nothing to compare")
  }

  func testDragWaypointsAreCheckedLiveAndInsideTheWindow() throws {
    try leases.set(Lease(id: "F", agent: Agent(name: "clara", colour: "#0a0"), window: nil, expires: t0.addingTimeInterval(600)))
    let w = ref("ok")
    mac.nodes["ok"]!.label = "Gone"
    XCTAssertEqual(error { try self.act(.drag, .point(CGPoint(x: 10, y: 10)), lease: "F") { $0.method = .foreground; $0.to = w } }?.code, .staleRef)
    mac.posted = []
    let out = error { try self.act(.drag, .point(CGPoint(x: 10, y: 10)), lease: "F") { $0.method = .foreground; $0.to = .point(CGPoint(x: 900, y: 10)) } }
    XCTAssertEqual(out?.code, .badRequest)
    let mid = error { try self.act(.drag, .point(CGPoint(x: 10, y: 10)), lease: "F") { $0.method = .foreground; $0.waypoints = [.point(CGPoint(x: -5, y: 10))]; $0.to = .point(CGPoint(x: 20, y: 20)) } }
    XCTAssertEqual(mid?.code, .badRequest)
    XCTAssertFalse(mac.posted.contains { if case .mouse(.down, _, _, _, _, _) = $0 { return true }; return false }, "no button went down")
  }

  func testTheReplyNamesWhatWasActedOnAndANewTitle() throws {
    mac.onPerform = { [unowned self] _ in mac.windows[7]!.title = "Sent" }
    let r = try act(.click, ref("ok"))
    XCTAssertEqual(r["acted"] as? NSDictionary, ["role": "button", "label": "OK"] as NSDictionary)
    XCTAssertEqual(r["window_title"] as? String, "Sent")
    mac.onPerform = nil
    let same = try act(.click, ref("ok"))
    XCTAssertNil(same["window_title"], "unchanged titles are not repeated")
  }

  func testTheReplyMarksAPasswordFieldAndLeavesItUnnamed() throws {
    // What macOS reports for a password field: a text field by role, secure by subrole. Its label can say whose
    // password it is, so the reply carries the role and a mark, as describe does, and no name.
    mac.nodes["pw"] = NodeInfo(role: "AXTextField", subrole: "AXSecureTextField", label: "Password for alex@bakery.example",
                               frame: CGRect(x: 150, y: 240, width: 200, height: 24))
    XCTAssertEqual(try act(.focus, ref("pw"))["acted"] as? NSDictionary, ["role": "textField", "label": "", "secure": true] as NSDictionary)
    XCTAssertEqual(try act(.setValue, ref("pw")) { $0.text = "pear-tart-recipe" }["acted"] as? NSDictionary,
                   ["role": "textField", "label": "", "secure": true] as NSDictionary)
    mac.nodes["byRole"] = NodeInfo(role: "AXSecureTextField", label: "Passphrase", frame: CGRect(x: 150, y: 280, width: 200, height: 24))
    XCTAssertEqual(try act(.focus, ref("byRole"))["acted"] as? NSDictionary, ["role": "secureTextField", "label": "", "secure": true] as NSDictionary)
    // Any other field keeps its name and carries no mark.
    mac.nodes["field"]!.label = "Subject"
    XCTAssertEqual(try act(.focus, ref("field"))["acted"] as? NSDictionary, ["role": "textField", "label": "Subject"] as NSDictionary)
  }

  func testARefusalNeverNamesAPasswordField() throws {
    // Two refusals quote an element's name: a disabled control, and a ref whose name changed since it was read.
    mac.nodes["pw"] = NodeInfo(role: "AXTextField", subrole: "AXSecureTextField", label: "Password for alex@bakery.example",
                               frame: CGRect(x: 150, y: 240, width: 200, height: 24), enabled: false)
    let disabled = error { try self.act(.focus, self.ref("pw")) }
    XCTAssertEqual(disabled?.extra["reason"] as? String, "disabled")
    XCTAssertTrue(disabled?.detail.hasSuffix("(textField) is disabled; nothing was done") == true, disabled?.detail ?? "")
    mac.nodes["pw"]!.enabled = true
    let read = ref("pw")
    mac.nodes["pw"]!.label = "Password for sam@bakery.example"
    let renamed = error { try self.act(.focus, read) }
    XCTAssertEqual(renamed?.code, .staleRef)
    XCTAssertTrue(renamed?.detail.contains("its name changed") == true, renamed?.detail ?? "")
    XCTAssertFalse(renamed?.detail.contains("bakery.example") == true, renamed?.detail ?? "")
  }

  func testAPickedElementIsNamed() throws {
    mac.candidates = [("ok", mac.nodes["ok"]!, false, false, 7)]
    let r = try act(.click, .point(CGPoint(x: 70, y: 65)))
    XCTAssertEqual((r["acted"] as? JSON)?["label"] as? String, "OK")
  }

  // 2. one action per app, and checks after the wait

  /// Holds an action on window 7 (pid 200) inside its press, runs `second` on another thread, and reports whether it
  /// finished while the first was held, and what it threw.
  func whileHeld(change: () -> Void = {}, _ second: @escaping () throws -> Any) -> (finishedEarly: Bool, error: ScreenError?) {
    let entered = DispatchSemaphore(value: 0), release = DispatchSemaphore(value: 0)
    let done1 = DispatchSemaphore(value: 0), done2 = DispatchSemaphore(value: 0)
    let t = ref("ok")
    mac.onPerform = { e in if e == "ok" { entered.signal(); release.wait() } }
    DispatchQueue.global().async { _ = try? self.act(.click, t); done1.signal() }
    entered.wait()
    var thrown: ScreenError?
    DispatchQueue.global().async {
      do { _ = try second() } catch { thrown = error as? ScreenError }
      done2.signal()
    }
    let early = done2.wait(timeout: .now() + 0.2) == .success
    change()
    release.signal()
    XCTAssertEqual(done1.wait(timeout: .now() + 5), .success)
    if !early { XCTAssertEqual(done2.wait(timeout: .now() + 5), .success) }
    mac.onPerform = nil
    return (early, thrown)
  }

  func addWindow8(pid: Int32) throws -> Target {
    mac.windows[8] = WindowInfo(id: 8, pid: pid, bundle: pid == 200 ? "com.example.target" : "com.example.other", app: "Other",
                                frame: CGRect(x: 100, y: 600, width: 300, height: 300))
    try leases.set(Lease(id: "M", agent: Agent(name: "doc", colour: "#00a"), window: 8, expires: t0.addingTimeInterval(600)))
    mac.nodes["b"] = NodeInfo(role: "AXButton", label: "B", actions: ["AXPress"], frame: CGRect(x: 150, y: 650, width: 60, height: 30))
    return ref("b", window: 8)
  }

  func testTwoWindowsOfOneAppNeverActAtOnce() throws {
    let b = try addWindow8(pid: 200)
    let r = whileHeld { try self.act(.click, b, window: 8, lease: "M") }
    XCTAssertFalse(r.finishedEarly, "the same app's other window waits for the first action")
    XCTAssertNil(r.error)
  }

  func testDifferentAppsStillRunConcurrently() throws {
    let b = try addWindow8(pid: 300)
    let r = whileHeld { try self.act(.click, b, window: 8, lease: "M") }
    XCTAssertTrue(r.finishedEarly)
    XCTAssertNil(r.error)
  }

  func testEverythingIsCheckedAgainAfterWaitingForTheApp() throws {
    let b = try addWindow8(pid: 200)
    XCTAssertEqual(whileHeld(change: { self.mac.windows[8]!.minimized = true }) { try self.act(.click, b, window: 8, lease: "M") }.error?.code, .minimized)
    mac.windows[8]!.minimized = false
    XCTAssertEqual(whileHeld(change: { self.mac.locked = true }) { try self.act(.click, b, window: 8, lease: "M") }.error?.code, .locked)
    mac.locked = false
    XCTAssertEqual(whileHeld(change: { self.mac.windows[8] = nil }) { try self.act(.click, b, window: 8, lease: "M") }.error?.code, .noWindow)
    _ = try addWindow8(pid: 200)
    XCTAssertEqual(whileHeld(change: { self.mac.hidden.insert("com.example.target") }) { try self.act(.click, b, window: 8, lease: "M") }.error?.code, .hiddenApp)
    XCTAssertFalse(mac.log.contains("perform b AXPress"))
  }

  // 3. retryable and typed_chars

  func testRetryableSaysWhetherInputLeftTheHelper() throws {
    mac.keyWindow = 8
    let before = error { try self.act(.type, nil) { $0.text = "x" } }
    XCTAssertEqual(before?.code, .needsForeground)
    XCTAssertEqual(before?.retryable, true)
    XCTAssertEqual(Wire.failure(1, before!)["retryable"] as? Bool, true)
    mac.keyWindow = 7

    mac.axResult = .failed("cannot complete")
    let after = error { try self.act(.click, self.ref("ok")) }
    XCTAssertEqual(after?.code, .failed)
    XCTAssertEqual(after?.retryable, false, "an uncertain press may have happened")
    mac.axResult = .ok

    // A refusal with the same code before anything went is still retryable: decided by delivery, not the code.
    mac.nodes["ok"]!.actions = ["AXShowMenu"]
    let none = error { try self.act(.click, self.ref("ok")) { $0.method = .ax } }
    XCTAssertEqual(none?.code, .failed)
    XCTAssertEqual(none?.retryable, true)
  }

  func testInterruptedTypingSaysHowManyCharactersWent() throws {
    var downs = 0
    mac.onPost = { [unowned self] e in
      if case let .key(k) = e, k.down { downs += 1; if downs == 3 { _ = leases.noteUserInput(window: 7, now: t0.addingTimeInterval(1)) } }
    }
    let e = error { try self.act(.type, nil) { $0.text = "secret-ish" } }
    XCTAssertEqual(e?.code, .userActive)
    XCTAssertEqual(e?.extra["typed_chars"] as? Int, 3)
    XCTAssertEqual(e?.retryable, false)
    let wire = Wire.failure(9, e!)
    XCTAssertEqual(wire["typed_chars"] as? Int, 3)
    XCTAssertFalse("\(wire)".contains("secret"), "typed text is never repeated")
  }

  func testStoppedMidTypingCountsToo() throws {
    var downs = 0
    mac.onPost = { [unowned self] e in if case let .key(k) = e, k.down { downs += 1; if downs == 2 { _ = leases.stop() } } }
    let e = error { try self.act(.type, nil) { $0.text = "abcd" } }
    XCTAssertEqual(e?.code, .stopped)
    XCTAssertEqual(e?.extra["typed_chars"] as? Int, 2)
  }

  // 4. password fields

  func testTypingNeverStartsInAPasswordField() throws {
    mac.focusedSecure = { true }
    let e = error { try self.act(.type, nil) { $0.text = "hunter2" } }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.extra["reason"] as? String, "secure_field")
    XCTAssertEqual(e?.retryable, false, "the same call would be refused again")
    XCTAssertEqual(e?.detail, "keyboard focus is in a password field, so typing stopped; nothing more was typed. Name the field you mean by its ref to type into it")
    XCTAssertNil(e?.extra["typed_chars"])
    XCTAssertFalse(e!.detail.contains("hunter2"))
    XCTAssertTrue(mac.posted.isEmpty)
  }

  func testATabIntoAPasswordFieldStopsTheRestOfTheText() throws {
    var tabbed = false
    mac.onPost = { e in if case let .key(k) = e, k.keyCode == 48, k.down { tabbed = true } }
    mac.focusedSecure = { tabbed }
    let e = error { try self.act(.type, self.ref("field")) { $0.text = "user\tpassw0rd" } }
    XCTAssertEqual(e?.extra["reason"] as? String, "secure_field")
    XCTAssertEqual(e?.extra["typed_chars"] as? Int, 5, "user and the Tab")
    XCTAssertEqual(e?.retryable, false)
    let chars = mac.posted.compactMap { e -> String? in if case let .key(k) = e, k.down { return k.unicode ?? "⇥" }; return nil }.joined()
    XCTAssertEqual(chars, "user⇥")
    XCTAssertFalse(e!.detail.contains("passw0rd"))
  }

  func testAReturnIntoAPasswordFieldStopsToo() throws {
    var returned = false
    mac.onPost = { e in if case let .key(k) = e, k.keyCode == 36, k.down { returned = true } }
    mac.focusedSecure = { returned }
    let e = error { try self.act(.type, nil) { $0.text = "me\nhidden" } }
    XCTAssertEqual(e?.extra["typed_chars"] as? Int, 3)
  }

  func testTabSeparatedTextUsesRealKeysAndStopsWhenAnotherWindowTakesTheKeyboard() throws {
    mac.onPost = { [unowned self] e in if case let .key(k) = e, k.down, k.keyCode == 36 { mac.keyWindow = 8 } }
    let e = error { try self.act(.type, nil) { $0.text = "A\tB\r\nC" } }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.extra["reason"] as? String, "focus_changed")
    XCTAssertEqual(e?.extra["typed_chars"] as? Int, 4)
    XCTAssertEqual(e?.retryable, false)
    // Each letter goes on the key a US keyboard has for it (A is 0, B is 11), between the Tab and the Return.
    XCTAssertEqual(mac.posted.compactMap { event -> UInt16? in
      if case let .key(k) = event { return k.keyCode }
      return nil
    }, [0, 0, 48, 48, 11, 11, 36, 36])
  }

  func testAnUnchangedFirstFieldNeverReplaysMultiFieldText() throws {
    mac.values["field"] = ""
    for op in [ActOp.type, .setValue] {
      mac.ignoreSetValue = true
      _ = try act(op, ref("field")) { $0.text = "A\tB" }
      XCTAssertFalse(mac.log.contains { $0.hasPrefix("insert ") || $0.hasPrefix("paste ") })
    }
    XCTAssertEqual(mac.posted.count, 12)
  }

  func testKeySequenceRechecksSecureFocusAndWindowAfterTab() throws {
    let keys = try Keys.parseSequence("tab,a")
    mac.focusedSecure = { [unowned self] in !mac.posted.isEmpty }
    let e = error { try self.act(.keys, nil) { $0.keys = keys } }
    XCTAssertEqual(e?.extra["reason"] as? String, "secure_field")
    XCTAssertEqual(e?.retryable, false)
    XCTAssertEqual(mac.posted.count, 2)
    mac.focusedSecure = { false }
    mac.onPost = { [unowned self] _ in mac.keyWindow = 8 }
    let lost = error { try self.act(.keys, nil) { $0.keys = keys } }
    XCTAssertEqual(lost?.code, .failed)
    XCTAssertEqual(lost?.extra["reason"] as? String, "focus_changed")
    XCTAssertEqual(lost?.extra["combos_sent"] as? Int, 1)
    XCTAssertEqual(lost?.retryable, false)
    XCTAssertEqual(mac.posted.count, 4)
  }

  func testForegroundSequenceStopsOnAppSwitchOrLossOfTheSeparateForegroundLease() throws {
    let keys = try Keys.parseSequence("tab,a")
    try leases.set(Lease(id: "F", agent: Agent(name: "clara", colour: "#0a0"), window: nil, expires: t0.addingTimeInterval(60)))
    mac.onPost = { [unowned self] _ in mac.front = 300 }
    let e = error { try self.act(.keys, nil) { $0.method = .foreground; $0.keys = keys } }
    XCTAssertEqual(e?.extra["reason"] as? String, "focus_changed")
    XCTAssertEqual(mac.posted.count, 2)
    XCTAssertEqual(mac.front, 300)
    mac.onPost = { [unowned self] _ in _ = leases.clear("F") }
    XCTAssertEqual(error { try self.act(.type, nil) { $0.method = .foreground; $0.text = "ab" } }?.code, .notLeased)
    XCTAssertEqual(mac.posted.count, 4, "the first key went up but the second never went down")
  }

  /// Two clients can be given one agent id, and each holds its own windows. Under the foreground hold of one, an
  /// act in front of the other is not the holder's: it would bring its window forward over what the holder
  /// arranged there. So it needs the hold of its own connection, and without it nothing is sent or brought forward.
  func testAnActInFrontUnderTheHoldOfAnotherConnectionSendsNothing() throws {
    let clara = Agent(name: "clara", colour: "#0a0")
    try leases.set(Lease(id: "L", agent: clara, window: 7, expires: t0.addingTimeInterval(600)), client: "c2", now: t0)
    try leases.set(Lease(id: "F", agent: clara, window: nil, expires: t0.addingTimeInterval(60)), client: "c1", now: t0)
    let typed = error { try self.act(.type, nil) { $0.method = .foreground; $0.text = "ab" } }
    let clicked = error { try self.act(.click, .point(CGPoint(x: 100, y: 110))) { $0.method = .foreground } }
    for e in [typed, clicked] {
      XCTAssertEqual(e?.code, .notLeased)
      XCTAssertEqual(e?.detail, "foreground input needs the foreground lease, and \"clara\" holds it through another client")
      XCTAssertEqual(e?.extra["input_sent"] as? Bool, false)
      XCTAssertNil(e?.extra["reason"], "as the refusal for no hold at all")
    }
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertEqual(mac.front, 100, "its window is not brought forward either")
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("activate") || $0.hasPrefix("raise") })
    // With the hold of its own connection the same keys go, whatever the act then reads of them.
    try leases.set(Lease(id: "F", agent: clara, window: nil, expires: t0.addingTimeInterval(60)), client: "c2", now: t0)
    _ = try? act(.type, nil) { $0.method = .foreground; $0.text = "ab" }
    XCTAssertEqual(mac.posted.count, 4)
    XCTAssertEqual(mac.front, 200)
  }

  /// A text typed in front is checked before every key. When the foreground goes to another client in the middle
  /// of it, the next key is not sent: the new holder has arranged the front by then. That held between two agent
  /// ids, and it holds for a second connection of the same id now.
  func testATextTypedInFrontStopsAtTheNextKeyWhenTheForegroundGoesToAnotherConnection() throws {
    let clara = Agent(name: "clara", colour: "#0a0")
    let through = "foreground input needs the foreground lease, and \"clara\" holds it through another client"
    for (taker, says) in [(clara, through), (Agent(name: "doc", colour: "#00a"), "foreground input needs the foreground lease")] {
      setUp()
      var t = t0
      runner.now = { t }
      try leases.set(Lease(id: "L", agent: clara, window: 7, expires: t0.addingTimeInterval(600)), client: "c1", now: t0)
      try leases.set(Lease(id: "F", agent: clara, window: nil, expires: t0.addingTimeInterval(600)), client: "c1", now: t0)
      // The app takes a minute over the first key, by the fake's clock: a minute with no input in front and no
      // renewal. Another connection takes the foreground then, and brings its own app forward.
      var downs = 0
      var displaced: [String]?
      mac.onPost = { [unowned self] e in
        guard case let .key(k) = e, k.down else { return }
        downs += 1
        guard downs == 1 else { return }
        t = t0.addingTimeInterval(61)
        displaced = (try? leases.set(Lease(id: "G", agent: taker, window: nil, expires: t.addingTimeInterval(600)), client: "c2", now: t))?.map(\.id)
        mac.front = 300
      }
      let e = error { try self.act(.type, nil) { $0.method = .foreground; $0.text = "abcdefghi" } }
      XCTAssertEqual(displaced, ["F"], taker.name)
      XCTAssertEqual(e?.code, .notLeased, taker.name)
      XCTAssertEqual(e?.detail, says)
      XCTAssertEqual(e?.extra["typed_chars"] as? Int, 1, taker.name)
      XCTAssertEqual(e?.extra["input_sent"] as? Bool, true, taker.name)
      XCTAssertEqual(e?.retryable, false, taker.name)
      XCTAssertEqual(mac.posted.count, 2, "\(taker.name): the first key went up and no other went down")
    }
  }

  func testAPointClickOnAPasswordFieldIsRefused() throws {
    let pw = NodeInfo(role: "AXTextField", subrole: "AXSecureTextField", frame: CGRect(x: 150, y: 200, width: 200, height: 24))
    mac.candidates = [("pw", pw, false, true, 7)]
    let e = error { try self.act(.click, .point(CGPoint(x: 100, y: 110))) }
    XCTAssertEqual(e?.extra["reason"] as? String, "secure_field")
    let ev = error { try self.act(.click, .point(CGPoint(x: 100, y: 110))) { $0.method = .event } }
    XCTAssertEqual(ev?.extra["reason"] as? String, "secure_field")
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertFalse(mac.log.contains("focus pw"))
  }

  /// A refusal that sent nothing says why, and `retryable` says whether the same call may work if it is sent again:
  /// false with the way that works where it would be refused again, true where the app may answer the next time.
  /// A refusal that is not retryable and names no reason is left for input that may have arrived.
  func testARefusalThatSentNothingNamesItsReasonAndWhetherTheSameCallMayWork() throws {
    let at = Target.point(CGPoint(x: 100, y: 110))
    let pw = NodeInfo(role: "AXTextField", subrole: "AXSecureTextField", frame: CGRect(x: 150, y: 200, width: 200, height: 24))
    let lamp = NodeInfo(role: "AXCheckBox", label: "Lit", value: "0", actions: [], frame: CGRect(x: 150, y: 150, width: 60, height: 30))
    let cases: [(name: String, reason: String, again: Bool, says: String, run: () throws -> Any)] = [
      ("a disabled control", "disabled", false, "is disabled; nothing was done",
       { self.mac.nodes["ok"]!.enabled = false; return try self.act(.click, self.ref("ok")) }),
      ("a click by point on a password field", "secure_field", false, "nothing was clicked. Name the field by its ref to act on it",
       { self.mac.candidates = [("pw", pw, false, true, 7)]; return try self.act(.click, at) }),
      ("typing with the keyboard in a password field", "secure_field", false, "nothing more was typed. Name the field you mean by its ref to type into it",
       { self.mac.focusedSecure = { true }; return try self.act(.type, nil) { $0.text = "x" } }),
      ("a key with the keyboard in a password field", "secure_field", false, "nothing more was typed. Name the field you mean by its ref to type into it",
       { self.mac.focusedSecure = { true }; return try self.act(.keys, nil) { $0.keys = try! Keys.parseSequence("a") } }),
      ("a read-only value", "not_settable", false, "nothing was written. Where it takes typing, send the value with method event, which selects what the field holds and types over it; a type would add to it",
       { self.mac.setResult = .notSettable("AXValue"); return try self.act(.setValue, self.ref("field")) { $0.text = "x" } }),
      ("a write the element does not take", "unsupported_action", false, "nothing was written. Use another target or value, or key events",
       { self.mac.setResult = .unsupported("AXError -25205"); return try self.act(.setValue, self.ref("field")) { $0.text = "x" } }),
      ("a box with a read-only value and no press", "unsupported_action", false, "nothing was done. Click it instead",
       { self.mac.nodes["lamp"] = lamp; self.mac.values["lamp"] = "0"; self.mac.attrResults["AXValue"] = .notSettable("AXValue")
         return try self.act(.action, self.ref("lamp")) { $0.action = "check" } }),
      ("an element that cannot scroll itself into view", "unsupported_action", false, "scroll its container instead",
       { try self.act(.action, self.ref("ok")) { $0.action = "scroll_to" } }),
      ("nothing to press by accessibility under a point", "unsupported_action", false, "nothing was done. Use method auto or event, or a ref",
       { try self.act(.click, at) { $0.method = .ax } }),
      ("a double click by accessibility", "unsupported_action", false, "use a ref or method auto",
       { try self.act(.click, at) { $0.method = .ax; $0.count = 2 } }),
      ("a session shortcut", "blocked_shortcut", false, "session shortcuts are never sent",
       { try self.act(.keys, nil) { $0.keys = [Keys.Combo(mods: [.cmd, .ctrl], keyCode: 12, char: nil)] } }),
      ("a value the app would not answer for", "settable_unknown", true, "nothing was sent",
       { self.mac.setResult = .settableUnknown("AXValue", AXCode.cannotComplete); return try self.act(.setValue, self.ref("field")) { $0.text = "x" } }),
    ]
    for c in cases {
      setUp()
      let e = error(c.run)
      XCTAssertNotNil(e, "\(c.name): refused")
      XCTAssertEqual(e?.extra["reason"] as? String, c.reason, c.name)
      XCTAssertEqual(e?.retryable, c.again, c.name)
      XCTAssertTrue(e?.detail.hasSuffix(c.says) == true, "\(c.name): \(e?.detail ?? "")")
      XCTAssertTrue(mac.posted.isEmpty, "\(c.name): no event went out")
      XCTAssertFalse(mac.log.contains { l in ["perform", "insert", "paste", "menu ", "replace-selection", "focus "].contains { l.hasPrefix($0) } }, "\(c.name): \(mac.log)")
    }
  }

  /// `needs_foreground` is read by its code: with `retryable: true` nothing was sent, the same act works with the
  /// window in front, and the sentence names the method to send it with. A second window of the app that has the
  /// keyboard gives it up when this one comes forward, so it is named beside that method and not in place of it. An
  /// Open or Save panel does not, so there the sentence names the panel alone. Once a click for focus has gone out,
  /// the refusal is not retryable, and it says that the click went and what is known of it.
  func testNeedsForegroundSentNothingAndNamesMethodForeground() throws {
    let menus = FakeAX(nodes: [
      "bar": (NodeInfo(role: "AXMenuBar"), ["apple", "undo", "redo"]),
      "apple": (NodeInfo(role: "AXMenuBarItem", label: "Apple"), []),
      "undo": (NodeInfo(role: "AXMenuItem", label: "Undo", enabled: false, shortcut: MenuShortcut(char: "Z")), []),
      "redo": (NodeInfo(role: "AXMenuItem", label: "Redo", shortcut: MenuShortcut(char: "Y")), []),
    ])
    let cases: [(name: String, says: String, run: () throws -> Any)] = [
      ("keys while another window of the app is key", "so keys would go there; retry with method foreground",
       { self.mac.keyWindow = 8; return try self.act(.keys, nil) { $0.keys = try! Keys.parseSequence("return") } }),
      ("typing while the app names no key window", "so keys could go elsewhere; retry with method foreground",
       { self.mac.keyWindow = nil; return try self.act(.type, nil) { $0.text = "x" } }),
      ("a drag", "drags only work in the foreground; retry with method foreground",
       { try self.act(.drag, .point(CGPoint(x: 20, y: 20))) { $0.to = .point(CGPoint(x: 80, y: 80)) } }),
      ("a value that is written and whose Return needs the key window", "so keys would go there; retry with method foreground",
       { self.mac.keyWindow = 8; self.mac.nodes["field"]!.actions = ["AXConfirm"]; self.mac.performResults["AXConfirm"] = .unsupported("refused")
         return try self.act(.setValue, self.ref("field")) { $0.text = "5"; $0.confirm = true } }),
      ("a shortcut whose menu item is disabled", "Menu item Undo is disabled. Check the command before retrying with method foreground.",
       { self.mac.unpressedMenu = menus; return try self.act(.keys, nil) { $0.keys = try! Keys.parseSequence("cmd+z") } }),
      ("a shortcut whose menu item could not be pressed", "could not be pressed through accessibility. Check the command before retrying with method foreground.",
       { self.mac.unpressedMenu = menus; return try self.act(.keys, nil) { $0.keys = try! Keys.parseSequence("cmd+y") } }),
    ]
    for c in cases {
      setUp()
      let e = error(c.run)
      XCTAssertEqual(e?.code, .needsForeground, c.name)
      XCTAssertEqual(e?.retryable, true, c.name)
      XCTAssertTrue(e?.detail.hasSuffix(c.says) == true, "\(c.name): \(e?.detail ?? "")")
      XCTAssertFalse(e?.detail.contains("foreground: true") == true, "\(c.name): \(e?.detail ?? "")")
      XCTAssertTrue(mac.posted.isEmpty, "\(c.name): no event went out")
    }
    // The app's other document has the keyboard. The window server lists it before this one, whether it covers any
    // of it or, as here, stands beside it: what the refusal says of it is that it has the keyboard, and it names
    // the window beside the method, not in place of it.
    setUp()
    let other = WindowInfo(id: 8, pid: 200, bundle: "com.example.target", app: "Target", title: "Harbour notes", frame: CGRect(x: 800, y: 100, width: 400, height: 300))
    mac.keyWindow = 8
    mac.blockerList = [Blocker(window: other, modal: false)]
    let second = error { try self.act(.keys, nil) { $0.keys = try! Keys.parseSequence("return") } }
    XCTAssertEqual(second?.code, .needsForeground)
    XCTAssertEqual(second?.retryable, true)
    XCTAssertNil(second?.extra["reason"])
    XCTAssertEqual((second?.extra["blocked_by"] as? JSON)?["window"] as? Int, 8)
    XCTAssertEqual(second?.detail, "window 8 \"Harbour notes\" (Target) has the keyboard, not window 7, so keys would go there; retry with method foreground, or act in window 8")
    XCTAssertTrue(mac.posted.isEmpty)
    // An Open panel that has the keyboard keeps it with the window in front as well, and is not marked modal: the
    // way on is in the panel, and no method is named.
    setUp()
    let open = WindowInfo(id: 57773, pid: 30442, bundle: Stacking.openSavePanelBundle, app: "Open and Save Panel Service", title: "Open",
                          frame: CGRect(x: 100, y: 100, width: 600, height: 400))
    mac.keyWindow = 57773
    mac.blockerList = [Blocker(window: open, modal: false)]
    let panelled = error { try self.act(.keys, nil) { $0.keys = try! Keys.parseSequence("return") } }
    XCTAssertEqual(panelled?.code, .needsForeground)
    XCTAssertEqual(panelled?.retryable, true)
    XCTAssertNil(panelled?.extra["reason"])
    XCTAssertEqual((panelled?.extra["blocked_by"] as? JSON)?["window"] as? Int, 57773)
    XCTAssertEqual(panelled?.detail, "window 57773 \"Open\" (Open and Save Panel Service) has the keyboard, not window 7; act in window 57773 instead")
    XCTAssertTrue(mac.posted.isEmpty)
    setUp()
    mac.keyWindow = 8
    mac.candidates = [("field", mac.nodes["field"]!, false, true, 7)]
    let clicked = error { try self.act(.type, self.ref("field")) { $0.text = "hi" } }
    XCTAssertEqual(clicked?.code, .needsForeground)
    XCTAssertEqual(clicked?.retryable, false, "the click for focus went out")
    XCTAssertEqual(clicked?.extra["focus_click"] as? Bool, true)
    XCTAssertEqual(clicked?.extra["reason"] as? String, "focus_elsewhere", "the app names another window, so the click was seen to change nothing")
    XCTAssertTrue(clicked?.detail.hasSuffix("the field was clicked once, so read the window first") == true, clicked?.detail ?? "")
    XCTAssertFalse(mac.posted.isEmpty)
  }

  /// A modal window of the app has the keyboard whether the app is in front or not, so keys for a window behind it
  /// would be refused in front as well. The refusal is not retryable and names its own reason and the window, as a
  /// menu command's does, and nothing is sent first: no key, and no click to bring the keyboard over. A value that
  /// accessibility wrote before the keys were due is written, and the refusal says what it left.
  func testKeysForAWindowBehindAModalWindowOfItsAppAreBlocked() throws {
    let dialog = WindowInfo(id: 9, pid: 200, bundle: "com.example.target", app: "Target", title: "Save changes?", frame: CGRect(x: 200, y: 200, width: 300, height: 120))
    let holds = "window 9 \"Save changes?\" (Target) is a dialog and has the keyboard"
    let cases: [(name: String, run: () throws -> Any)] = [
      ("keys", { try self.act(.keys, nil) { $0.keys = try! Keys.parseSequence("return") } }),
      ("typing with no target", { try self.act(.type, nil) { $0.text = "hi" } }),
      ("typing into a field by ref", { try self.act(.type, self.ref("field")) { $0.text = "hi" } }),
      ("a value by keys", { try self.act(.setValue, self.ref("field")) { $0.text = "hi"; $0.method = .event } }),
    ]
    for c in cases {
      setUp()
      mac.windows[9] = dialog
      mac.keyWindow = 9
      mac.blockerList = [Blocker(window: dialog, modal: true)]
      mac.candidates = [("field", mac.nodes["field"]!, false, true, 7)]   // the field is there to be clicked for the keyboard
      let e = error(c.run)
      XCTAssertEqual(e?.code, .needsForeground, c.name)
      XCTAssertEqual(e?.extra["reason"] as? String, "blocked", c.name)
      XCTAssertEqual(e?.retryable, false, c.name)
      XCTAssertEqual((e?.extra["blocked_by"] as? JSON)?["window"] as? Int, 9, c.name)
      XCTAssertEqual(e?.detail, "\(holds), so keys would not reach window 7 in front either; act in window 9 instead", c.name)
      XCTAssertNil(e?.extra["focus_click"], c.name)
      XCTAssertTrue(mac.posted.isEmpty, "\(c.name): no key went out, and no click for the keyboard")
      XCTAssertFalse(mac.log.contains { $0.hasPrefix("focus ") || $0.hasPrefix("menu ") || $0.hasPrefix("paste ") }, "\(c.name): \(mac.log)")
    }
    // A dialog that has the keyboard only once the field was clicked for it: no key goes, and the refusal names the
    // click beside the dialog, since a click is input and what it did is the caller's to read.
    setUp()
    mac.windows[9] = dialog
    mac.values["field"] = ""
    mac.keyWindow = 8
    mac.candidates = [("field", mac.nodes["field"]!, false, true, 7)]
    mac.onPost = { [unowned self] e in
      if case .mouse(.up, _, _, _, _, _) = e { self.mac.keyWindow = 9; self.mac.blockerList = [Blocker(window: dialog, modal: true)] }
    }
    let late = error { try self.act(.type, self.ref("field")) { $0.text = "hi" } }
    XCTAssertEqual(late?.code, .needsForeground)
    XCTAssertEqual(late?.extra["reason"] as? String, "blocked")
    XCTAssertEqual(late?.extra["focus_click"] as? Bool, true)
    XCTAssertEqual(late?.retryable, false)
    XCTAssertEqual(late?.detail, "\(holds), so keys would not reach window 7 in front either; act in window 9 instead; the field was clicked once, so read the window first")
    XCTAssertFalse(mac.posted.contains { if case .key = $0 { return true }; return false }, "the click went, and no key after it")
    // With method foreground the window is brought forward first and the dialog keeps the keyboard: the same answer,
    // as the failure of an act that was sent in front.
    setUp()
    try leases.set(Lease(id: "F", agent: Agent(name: "clara", colour: "#0a0"), window: nil, expires: t0.addingTimeInterval(60)))
    mac.windows[9] = dialog
    mac.front = 200; mac.keyWindow = 9; mac.raiseTakesKey = false
    mac.blockerList = [Blocker(window: dialog, modal: true)]
    let front = error { try self.act(.keys, nil) { $0.keys = try! Keys.parseSequence("return"); $0.method = .foreground } }
    XCTAssertEqual(front?.code, .failed)
    XCTAssertEqual(front?.extra["reason"] as? String, "blocked")
    XCTAssertEqual(front?.retryable, false)
    XCTAssertEqual((front?.extra["blocked_by"] as? JSON)?["window"] as? Int, 9)
    XCTAssertEqual(front?.detail, "window 9 \"Save changes?\" (Target) is a dialog and still has the keyboard instead of window 7; nothing was sent. Act in window 9 instead")
    XCTAssertTrue(mac.posted.isEmpty)
    // A window that is not modal and kept the keyboard is no dialog: the same call may work the next time.
    let panel = WindowInfo(id: 8, pid: 200, bundle: "com.example.target", app: "Target", title: "Tools", frame: CGRect(x: 800, y: 100, width: 200, height: 300))
    mac.windows[8] = panel
    mac.keyWindow = 8
    mac.blockerList = [Blocker(window: panel, modal: false)]
    let stayed = error { try self.act(.keys, nil) { $0.keys = try! Keys.parseSequence("return"); $0.method = .foreground } }
    XCTAssertEqual(stayed?.code, .failed)
    XCTAssertNil(stayed?.extra["reason"])
    XCTAssertEqual(stayed?.retryable, true)
    XCTAssertEqual((stayed?.extra["blocked_by"] as? JSON)?["window"] as? Int, 8)
    XCTAssertEqual(stayed?.detail, "window 8 \"Tools\" (Target) still has the keyboard instead of window 7; nothing was sent. Act in window 8 instead")
    XCTAssertTrue(mac.posted.isEmpty)
    // A value written by accessibility needs no keyboard, so the dialog does not stand in its way.
    setUp()
    mac.windows[9] = dialog
    mac.keyWindow = 9
    mac.blockerList = [Blocker(window: dialog, modal: true)]
    XCTAssertEqual(try act(.setValue, ref("field")) { $0.text = "hi"; $0.method = .ax }["effect"] as? String, "changed")
    // One the field ignored, where the keys cannot take over: the refusal is the modal window's, after what the
    // write did.
    setUp()
    mac.windows[9] = dialog
    mac.keyWindow = 9
    mac.blockerList = [Blocker(window: dialog, modal: true)]
    mac.values["field"] = ""
    mac.ignoreSetValue = true
    let ignored = error { try self.act(.setValue, self.ref("field")) { $0.text = "hi" } }
    XCTAssertEqual(ignored?.code, .needsForeground)
    XCTAssertEqual(ignored?.extra["reason"] as? String, "blocked")
    XCTAssertEqual(ignored?.retryable, false)
    XCTAssertTrue(ignored?.detail.hasSuffix("did not take the accessibility write, and it could not be typed instead: \(holds), so keys would not reach window 7 in front either; act in window 9 instead") == true, ignored?.detail ?? "")
    XCTAssertTrue(mac.posted.isEmpty)
    // And one that is written and whose Return the modal window holds back: nothing was submitted, and the same call
    // would be held back again, where a second window's refusal may be sent again.
    setUp()
    mac.windows[9] = dialog
    mac.keyWindow = 9
    mac.blockerList = [Blocker(window: dialog, modal: true)]
    mac.nodes["field"]!.actions = ["AXConfirm"]
    mac.performResults["AXConfirm"] = .unsupported("refused")
    let unsubmitted = error { try self.act(.setValue, self.ref("field")) { $0.text = "5"; $0.confirm = true } }
    XCTAssertEqual(unsubmitted?.code, .needsForeground)
    XCTAssertEqual(unsubmitted?.extra["reason"] as? String, "blocked")
    XCTAssertEqual(unsubmitted?.retryable, false)
    XCTAssertEqual(unsubmitted?.detail, "nothing was submitted: \(holds), so keys would not reach window 7 in front either; act in window 9 instead")
    XCTAssertEqual(mac.values["field"], "5", "the value is written by then")
    XCTAssertTrue(mac.posted.isEmpty, "no Return went anywhere")
  }

  /// A focus write the element refused is all that went: nothing was pressed, clicked, typed or written, and the
  /// same call would be refused again. The refusal says so with a reason, and names another way to the keyboard.
  func testARefusedFocusNamesItsReasonAndAnotherWay() throws {
    let at = Target.point(CGPoint(x: 100, y: 110))
    let click = "the element refused focus; no key was sent. Click it first: keys sent with no target then go to it"
    let cases: [(name: String, says: String, run: () throws -> Any)] = [
      ("a focus by ref", "the element refused focus; nothing was pressed or typed. Click it instead",
       { try self.act(.focus, self.ref("field")) }),
      ("a click by point that would focus the field under it", "field refused focus; nothing was clicked. Click it with method event instead",
       { self.mac.candidates = [("field", self.mac.nodes["field"]!, false, true, 7)]; return try self.act(.click, at) }),
      ("keys aimed at a ref", click,
       { try self.act(.keys, self.ref("field")) { $0.keys = try! Keys.parseSequence("return") } }),
      ("a type at a row", click,
       { self.mac.nodes["row"] = NodeInfo(role: "AXRow", frame: CGRect(x: 150, y: 300, width: 200, height: 20)); self.mac.refusesFocus = ["row"]
         return try self.act(.type, self.ref("row")) { $0.text = "pi" } }),
      ("a type into a password field", "the element refused focus; no key was sent. Use set_value, which needs no keyboard focus",
       { self.mac.nodes["pw"] = NodeInfo(role: "AXTextField", subrole: "AXSecureTextField", frame: CGRect(x: 150, y: 240, width: 200, height: 24))
         self.mac.candidates = [("pw", self.mac.nodes["pw"]!, false, true, 7)]; self.mac.refusesFocus = ["pw"]
         return try self.act(.type, self.ref("pw")) { $0.text = "abc" } }),
      // A toolbar search field that takes the focus write and still is not editing.
      ("a search field that did not start editing", "the search field did not enter editing mode; nothing was written. Click in it first, then send the value again",
       { self.mac.refusesFocus = []; self.mac.nodes["field"]!.subrole = "AXSearchField"
         self.mac.nodes["group"] = NodeInfo(role: "AXGroup"); self.mac.nodes["toolbar"] = NodeInfo(role: "AXToolbar")
         self.mac.parents = ["field": "group", "group": "toolbar"]
         return try self.act(.setValue, self.ref("field")) { $0.text = "find" } }),
    ]
    for c in cases {
      setUp()
      mac.refusesFocus = ["field"]
      let e = error(c.run)
      XCTAssertEqual(e?.code, .failed, c.name)
      XCTAssertEqual(e?.extra["reason"] as? String, "focus_refused", c.name)
      XCTAssertEqual(e?.retryable, false, c.name)
      XCTAssertEqual(e?.detail, c.says, c.name)
      XCTAssertTrue(mac.posted.isEmpty, "\(c.name): no event went out")
      XCTAssertEqual(mac.log.filter { $0.hasPrefix("focus ") }.count, 1, "\(c.name): one focus write, \(mac.log)")
      XCTAssertFalse(mac.log.contains { l in ["perform", "insert", "paste", "set ", "menu ", "replace-selection"].contains { l.hasPrefix($0) } }, "\(c.name): \(mac.log)")
      XCTAssertNil(mac.values["field"], c.name)
    }
  }

  func testOnlyElementsOfTheNamedWindowArePicked() throws {
    mac.candidates = [("other", NodeInfo(role: "AXButton", label: "X", actions: ["AXPress"]), false, false, nil),
                      ("pw", NodeInfo(role: "AXSecureTextField"), false, true, 9)]
    _ = try act(.click, .point(CGPoint(x: 10, y: 10)))
    XCTAssertFalse(mac.log.contains("perform other AXPress"), "an element that will not name its window is not pressed")
    XCTAssertFalse(mac.posted.isEmpty, "and another window's password field does not block this window's click")
  }

  // 7. background typing, web press fallback, web menus

  func testTypingByRefIntoANonKeyWindowClicksTheFieldFirst() throws {
    mac.keyWindow = 8
    mac.candidates = [("field", mac.nodes["field"]!, false, true, 7)]
    mac.onPost = { [unowned self] e in if case .mouse(.up, _, _, _, _, _) = e { mac.keyWindow = 7 } }
    let r = try act(.type, ref("field")) { $0.text = "hi" }
    XCTAssertEqual(r["focus_click"] as? Bool, true)
    let first = mac.posted.first { if case .mouse(.down, _, _, _, _, _) = $0 { return true }; return false }
    if case let .mouse(_, _, global, _, _, _)? = first { XCTAssertEqual(global, CGPoint(x: 250, y: 212)) } else { XCTFail("no click") }
    XCTAssertTrue(mac.posted.contains { if case let .key(k) = $0 { return k.unicode == "h" }; return false })
  }

  func testTheFocusClickFallsBackToNeedsForegroundAndNeverClicksAButton() throws {
    mac.keyWindow = 8
    mac.candidates = [("field", mac.nodes["field"]!, false, true, 7)]
    XCTAssertEqual(error { try self.act(.type, self.ref("field")) { $0.text = "hi" } }?.code, .needsForeground, "still not key after the click")
    XCTAssertFalse(mac.posted.contains { if case .key = $0 { return true }; return false })
    mac.posted = []
    mac.candidates = [("send", NodeInfo(role: "AXButton", label: "Send", actions: ["AXPress"]), false, false, 7), ("field", mac.nodes["field"]!, false, true, 7)]
    XCTAssertEqual(error { try self.act(.type, self.ref("field")) { $0.text = "hi" } }?.code, .needsForeground)
    XCTAssertTrue(mac.posted.isEmpty, "a button over the field is never clicked")
    mac.nodes["ok"]!.actions = ["AXPress"]
    XCTAssertEqual(error { try self.act(.type, self.ref("ok")) { $0.text = "hi" } }?.code, .needsForeground)
    XCTAssertTrue(mac.posted.isEmpty, "only text roles get the click")
  }

  func testAnUnsupportedPressBecomesAClickAndAnUncertainOneIsNeverRepeated() throws {
    mac.axResult = .unsupported("web")
    let r = try act(.click, ref("ok"))
    XCTAssertEqual(r["method_used"] as? String, "event")
    XCTAssertEqual(r["fallback"] as? String, "event")
    XCTAssertEqual(mac.posted.filter { if case .mouse(.down, _, _, _, _, _) = $0 { return true }; return false }.count, 1)
    mac.posted = []
    mac.axResult = .failed("cannot complete")
    XCTAssertEqual(error { try self.act(.click, self.ref("ok")) }?.code, .failed)
    XCTAssertTrue(mac.posted.isEmpty)
    mac.axResult = .unsupported("web")
    XCTAssertEqual(error { try self.act(.click, self.ref("ok")) { $0.method = .ax } }?.code, .failed, "method ax never becomes an event")
    XCTAssertTrue(mac.posted.isEmpty)
  }

  func testACertainRefusalOfAPressAndAnUncertainOneEachSayWhichTheyAre() throws {
    // The app says the element has no such action here: nothing happened, and the reply names that for a caller.
    mac.axResult = .unsupported("web")
    let refused = error { try self.act(.click, self.ref("ok")) { $0.method = .ax } }
    XCTAssertEqual(refused?.code, .failed)
    XCTAssertEqual(refused?.extra["reason"] as? String, "unsupported_action")
    XCTAssertEqual(refused?.retryable, false, "the press left the helper, so the same call is not sent again")
    XCTAssertEqual(Wire.failure(1, refused!)["reason"] as? String, "unsupported_action")
    // An element with no press at all is refused before anything is sent, with the same reason.
    mac.axResult = .ok
    mac.nodes["ok"]!.actions = ["AXShowMenu"]
    let none = error { try self.act(.click, self.ref("ok")) { $0.method = .ax } }
    XCTAssertEqual(none?.extra["reason"] as? String, "unsupported_action")
    XCTAssertEqual(none?.retryable, true)
    mac.nodes["ok"]!.actions = ["AXPress", "AXShowMenu"]
    // A press that failed after it was sent, or has not returned, may have happened. It says so as a reason too,
    // so a caller cannot take it for a refusal and press again another way.
    mac.axResult = .failed("cannot complete")
    let uncertain = error { try self.act(.click, self.ref("ok")) }
    XCTAssertEqual(uncertain?.code, .failed)
    XCTAssertEqual(uncertain?.extra["reason"] as? String, "delivery_unknown")
    XCTAssertEqual(uncertain?.retryable, false)
    XCTAssertEqual(Wire.failure(1, uncertain!)["reason"] as? String, "delivery_unknown")
    mac.axResult = .stillRunning
    let late = error { try self.act(.click, self.ref("ok")) }
    XCTAssertEqual(late?.code, .timeout)
    XCTAssertEqual(late?.extra["reason"] as? String, "delivery_unknown")
    XCTAssertEqual(late?.retryable, false)
    // A named action goes the same way: a menu that was asked for and may have opened.
    mac.axResult = .failed("cannot complete")
    let menu = error { try self.act(.action, self.ref("ok")) { $0.action = "AXShowMenu" } }
    XCTAssertEqual(menu?.extra["reason"] as? String, "delivery_unknown")
    XCTAssertEqual(menu?.retryable, false)
    XCTAssertTrue(mac.posted.isEmpty, "none of them became an event click")
  }

  func testShowMenuIsSkippedInsideAWebArea() throws {
    mac.webArea = ["ok"]
    let r = try act(.click, ref("ok")) { $0.button = .right; $0.method = .ax }
    XCTAssertFalse(mac.log.contains("perform ok AXShowMenu"))
    XCTAssertEqual(r["fallback"] as? String, "event")
    XCTAssertTrue(mac.posted.contains { if case .mouse(.down, .right, _, _, _, _) = $0 { return true }; return false })
    mac.posted = []
    mac.candidates = [("ok", mac.nodes["ok"]!, false, false, 7)]
    _ = try act(.click, .point(CGPoint(x: 70, y: 65))) { $0.button = .right; $0.method = .ax }
    XCTAssertFalse(mac.log.contains("perform ok AXShowMenu"))
    XCTAssertFalse(mac.posted.isEmpty)
    mac.webArea = []
    _ = try act(.click, ref("ok")) { $0.button = .right; $0.method = .ax }
    XCTAssertTrue(mac.log.contains("perform ok AXShowMenu"), "outside a web page it is still used")
  }
}

/// The actions audit against vercel-labs/agent-desktop: crashes, false failures and unsafe input it found.
final class AuditActionTests: XCTestCase {
  var mac: FakeMac!
  var leases: LeaseTable!
  var runner: Runner<FakeMac>!
  let t0 = Date(timeIntervalSince1970: 2_000_000)
  let f = CGRect(x: 150, y: 150, width: 60, height: 30)

  override func setUp() {
    mac = FakeMac()
    mac.windows[7] = WindowInfo(id: 7, pid: 200, bundle: "com.example.target", app: "Target", frame: CGRect(x: 100, y: 100, width: 600, height: 400))
    mac.nodes["ok"] = NodeInfo(role: "AXButton", label: "OK", actions: ["AXPress"], frame: f)
    mac.nodes["field"] = NodeInfo(role: "AXTextField", value: "", frame: f)
    leases = LeaseTable()
    runner = Runner(platform: mac, leases: leases, refs: RefTable<String>())
    runner.now = { [unowned self] in self.t0 }
    runner.spawn = { _ in }
    try! leases.set(Lease(id: "L", agent: Agent(name: "clara", colour: "#0a0"), window: 7, expires: t0.addingTimeInterval(60)))
  }

  func ref(_ e: String) -> Target {
    runner.refs.observe(7, size: mac.windows[7]!.frame.size)
    return .ref(runner.refs.ref(for: e, window: 7))
  }
  func act(_ op: ActOp, _ target: Target?, lease: String = "L", _ edit: (inout ActRequest) -> Void = { _ in }) throws -> JSON {
    var a = ActRequest(op: op, window: 7); a.lease = lease; a.target = target; edit(&a)
    return try sentChecked(runner, mac, a)
  }
  func verb(_ e: String, _ name: String) throws -> JSON { try act(.action, ref(e)) { $0.action = name } }
  func error(_ f: () throws -> Any) -> ScreenError? {
    do { _ = try f(); return nil } catch { return error as? ScreenError }
  }

  // MARK: Chromium web tabs

  func testCheckingAChromiumTabPressesItAndNeverWritesItsValue() throws {
    mac.nodes["tab"] = NodeInfo(role: "AXRadioButton", subrole: "AXTabButton", label: "Inbox", value: "0", actions: ["AXPress"], frame: f)
    mac.onPress = { [unowned self] e in if e == "tab" { mac.values["tab"] = "1" } }
    let r = try verb("tab", "check")
    XCTAssertEqual(r["effect"] as? String, "changed")
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("attr tab") }, "AXValue on a Chromium tab crashes the browser")
    XCTAssertTrue(mac.log.contains("perform tab AXPress"))
    // An ordinary radio button still takes the value write first.
    mac.nodes["radio"] = NodeInfo(role: "AXRadioButton", label: "Left", value: "0", actions: ["AXPress"], frame: f)
    _ = try verb("radio", "check")
    XCTAssertTrue(mac.log.contains("attr radio AXValue=int(1)"))
  }

  // MARK: outline rows

  /// A Finder or Mail outline row: no AXExpand, unsettable disclosure attributes, and its triangle inside a cell.
  func outlineRow(press: AXOutcome) {
    mac.nodes["row"] = NodeInfo(role: "AXRow", label: "Documents", frame: f)
    mac.nodes["cell"] = NodeInfo(role: "AXCell", frame: f)
    mac.nodes["tri"] = NodeInfo(role: "AXDisclosureTriangle", actions: ["AXPress"], frame: f)
    mac.parents = ["cell": "row", "tri": "cell"]
    mac.states["row"] = AXState(expanded: false)
    mac.attrResults = ["AXDisclosing": .unsupported("AXDisclosing is not settable"), "AXExpanded": .unsupported("AXExpanded is not settable")]
    mac.performResults["AXPress"] = press
  }

  func testExpandingAnOutlineRowPressesTheTriangleInsideItsCellAndJudgesByReadback() throws {
    outlineRow(press: .failed("AXError -25205"))   // what Finder's triangle answers to a press that worked
    mac.onPerform = { [unowned self] e in if e == "tri" { mac.states["row"]?.expanded = true } }
    let r = try verb("row", "expand")
    XCTAssertEqual(r["effect"] as? String, "changed")
    XCTAssertEqual(mac.log.filter { $0.hasPrefix("perform") }, ["perform tri AXPress"])
  }

  func testAFailedTrianglePressThatChangedNothingIsUncertain() {
    outlineRow(press: .failed("AXError -25200"))
    let e = error { try self.verb("row", "collapse") }
    XCTAssertNil(e, "already collapsed: nothing to do")
    let open = error { try self.verb("row", "expand") }
    XCTAssertEqual(open?.code, .failed)
    XCTAssertTrue(open?.detail.contains("may have happened") == true, open?.detail ?? "")
    XCTAssertEqual(mac.log.filter { $0 == "perform tri AXPress" }.count, 1, "never pressed twice")
  }

  func testExpandUsesTheElementsOwnActionFirst() throws {
    mac.nodes["group"] = NodeInfo(role: "AXGroup", label: "Details", actions: ["AXExpand", "AXCollapse", "AXPress"], frame: f)
    mac.states["group"] = AXState(expanded: false)
    mac.onPerform = { [unowned self] e in mac.states[e]?.expanded = true }
    XCTAssertEqual(try verb("group", "expand")["effect"] as? String, "changed")
    XCTAssertEqual(mac.log.filter { $0.hasPrefix("perform") || $0.hasPrefix("attr") }, ["perform group AXExpand"])
  }

  func testARowThatTakesAPressIsPressedBeforeItsTriangle() throws {
    outlineRow(press: .ok)
    mac.nodes["row"]!.actions = ["AXPress"]
    mac.onPress = { [unowned self] e in if e == "row" { mac.states["row"]?.expanded = true } }
    XCTAssertEqual(try verb("row", "expand")["effect"] as? String, "changed")
    XCTAssertEqual(mac.log.filter { $0.hasPrefix("perform") }, ["perform row AXPress"])
  }

  // MARK: drags

  func testACancelledDragGoesBackAndReleasesWhereItStarted() throws {
    try leases.set(Lease(id: "F", agent: Agent(name: "clara", colour: "#0a0"), window: nil, expires: t0.addingTimeInterval(600)))
    var drags = 0
    mac.onPost = { [unowned self] ev in
      if case .mouse(.drag, _, _, _, _, _) = ev { drags += 1; if drags == 5 { _ = leases.noteUserInput(window: nil, now: t0.addingTimeInterval(1)) } }
    }
    let e = error { try self.act(.drag, .point(CGPoint(x: 10, y: 10)), lease: "F") { $0.method = .foreground; $0.to = .point(CGPoint(x: 300, y: 300)) } }
    XCTAssertEqual(e?.code, .userActive)
    let origin = CGPoint(x: 110, y: 110)
    let mice = mac.posted.compactMap { ev -> (MouseKind, CGPoint)? in if case let .mouse(k, _, g, _, _, _) = ev { return (k, g) }; return nil }
    let ups = mice.filter { $0.0 == .up }
    XCTAssertEqual(ups.count, 1)
    XCTAssertEqual(ups.first?.1, origin, "released where it started, never over whatever is midway")
    XCTAssertEqual(mice.suffix(2).map(\.0), [.drag, .up])
    XCTAssertEqual(mice.suffix(2).map(\.1), [origin, origin])
  }

  // MARK: session shortcuts

  func testSessionShortcutsAreNeverSentWhicheverWayTheyAreBuilt() throws {
    mac.menu = [(MenuShortcut(char: "\u{8}", virtualKey: 51, modifiers: 1), "File > Empty Trash"), (MenuShortcut(char: "Q"), "Target > Quit Target")]
    for (mods, code) in [([Modifier.cmd, .shift], UInt16(12)), ([.cmd, .opt], 53), ([.ctrl, .cmd], 12), ([.shift, .cmd], 51), ([.cmd, .shift, .opt, .ctrl], 51)] {
      for method in [InputMethod.auto, .foreground] {
        let e = error { try self.act(.keys, nil) { $0.keys = [Keys.Combo(mods: mods, keyCode: code, char: nil)]; $0.method = method } }
        XCTAssertEqual(e?.code, .badRequest, "\(mods) \(code)")
        XCTAssertEqual(e?.extra["reason"] as? String, "blocked_shortcut")
        XCTAssertEqual(e?.retryable, false)
      }
    }
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("menu") || $0.hasPrefix("activate") })
    let r = try act(.keys, nil) { $0.keys = [try! Keys.parseCombo("cmd+q")] }
    XCTAssertEqual(r["menu_item"] as? String, "Target > Quit Target", "plain cmd+q is allowed")
  }

  // MARK: grants, disabled refs, unadvertised actions, closed windows

  func testApiDisabledIsNoGrantAndNeverFallsBackToEvents() {
    XCTAssertTrue(AXCode.grade(AXCode.apiDisabled, write: false).isDenied)
    XCTAssertTrue(AXCode.grade(AXCode.apiDisabled, write: true).isDenied)
    XCTAssertFalse(AXCode.grade(AXCode.failure, write: false).isDenied)
    mac.performResults["AXPress"] = AXCode.grade(AXCode.apiDisabled, write: false)
    let e = error { try self.act(.click, self.ref("ok")) }
    XCTAssertEqual(e?.code, .noGrant)
    XCTAssertEqual(e?.retryable, false)
    XCTAssertTrue(mac.posted.isEmpty, "an event fallback needs the same grant")
    mac.performResults = [:]
    mac.setResult = .denied
    XCTAssertEqual(error { try self.act(.setValue, self.ref("field")) { $0.text = "x" } }?.code, .noGrant)
    mac.nodes["box"] = NodeInfo(role: "AXCheckBox", label: "Wrap", value: "0", actions: ["AXPress"], frame: f)
    mac.attrResults["AXValue"] = .denied
    XCTAssertEqual(error { try self.verb("box", "check") }?.code, .noGrant)
    XCTAssertFalse(mac.log.contains("perform box AXPress"))
  }

  func testADisabledRefIsRefusedBeforeAnythingIsSent() throws {
    mac.nodes["ok"]!.enabled = false
    for (op, edit) in [(ActOp.click, { (_: inout ActRequest) in }), (.press, { _ in }), (.type, { $0.text = "x" }), (.setValue, { $0.text = "x" }),
                       (.focus, { _ in }), (.action, { $0.action = "check" }), (.action, { $0.action = "scroll_to" })] as [(ActOp, (inout ActRequest) -> Void)] {
      let e = error { try self.act(op, self.ref("ok"), edit) }
      XCTAssertEqual(e?.code, .failed, "\(op)")
      XCTAssertEqual(e?.retryable, false)
      XCTAssertEqual(e?.extra["reason"] as? String, "disabled")
      XCTAssertTrue(e?.detail.contains("disabled") == true && e?.detail.contains("\"OK\"") == true, e?.detail ?? "")
    }
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("perform") || $0.hasPrefix("set") || $0.hasPrefix("focus") || $0.hasPrefix("glide") })
    XCTAssertTrue(mac.posted.isEmpty)
    mac.nodes["ok"]!.enabled = true
    XCTAssertNoThrow(try act(.click, ref("ok")))
  }

  func testScrollToNeedsTheActionAdvertised() throws {
    mac.nodes["row"] = NodeInfo(role: "AXRow", label: "Far", actions: [], frame: f)
    let e = error { try self.verb("row", "scroll_to") }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.retryable, false)
    XCTAssertFalse(mac.log.contains("perform row AXScrollToVisible"))
    mac.nodes["row"]!.actions = ["AXScrollToVisible"]
    _ = try verb("row", "scroll_to")
    XCTAssertTrue(mac.log.contains("perform row AXScrollToVisible"))
  }

  func testAScrollIntoViewThatMayHaveHappenedNamesNoReason() throws {
    // Showing an element twice is the same as showing it once, so a caller may go on and scroll another way. The
    // reply keeps its words and is still not the same call to send again, and it does not name delivery_unknown.
    mac.nodes["row"] = NodeInfo(role: "AXRow", label: "Far", actions: ["AXScrollToVisible", "AXPress"], frame: f)
    mac.performResults["AXScrollToVisible"] = .failed("cannot complete")
    let failed = try XCTUnwrap(error { try self.verb("row", "scroll_to") })
    XCTAssertEqual(failed.code, .failed)
    XCTAssertEqual(failed.retryable, false)
    XCTAssertNil(failed.extra["reason"])
    XCTAssertNil(Wire.failure(1, failed)["reason"])
    XCTAssertTrue(failed.detail.contains("it may have happened"), failed.detail)
    mac.performResults["AXScrollToVisible"] = .stillRunning
    let late = try XCTUnwrap(error { try self.verb("row", "scroll_to") })
    XCTAssertEqual(late.code, .timeout)
    XCTAssertEqual(late.retryable, false)
    XCTAssertNil(late.extra["reason"])
    // The app saying that the element has no such action is still a refusal that is certain.
    mac.performResults["AXScrollToVisible"] = .unsupported("AXError -25206")
    XCTAssertEqual(error { try self.verb("row", "scroll_to") }?.extra["reason"] as? String, "unsupported_action")
    // A press of the same element that fails the same way did something that must not be done twice, and says so.
    mac.performResults["AXPress"] = .failed("cannot complete")
    XCTAssertEqual(error { try self.act(.click, self.ref("row")) }?.extra["reason"] as? String, "delivery_unknown")
  }

  func testARefWhoseElementSaysItIsInAnotherWindowIsStale() throws {
    let r = ref("ok")
    mac.elementWindows["ok"] = 99   // the window it was read in closed; the element lingers with its old role and name
    XCTAssertEqual(error { try self.act(.click, r) }?.code, .staleRef)
    mac.elementWindows["ok"] = 7
    XCTAssertEqual(error { try self.act(.click, r) }?.code, .staleRef, "the ref was dropped, not revived")
    XCTAssertFalse(mac.log.contains("perform ok AXPress"))
    XCTAssertNoThrow(try act(.click, ref("ok")), "a fresh read in this window works")
    mac.elementWindows["ok"] = nil
    XCTAssertNoThrow(try act(.click, ref("ok")), "an element that cannot say is not refused")
  }

  // MARK: WebKit select-all and line ends

  func testAnIgnoredValueWriteIsReplacedThroughTheSelectionWithoutAKeyWindow() throws {
    mac.values["field"] = "old"
    mac.ignoreSetValue = true
    mac.selectionResult = .ok
    mac.keyWindow = 8   // another window is key: cmd+a and typing would go there
    let r = try act(.setValue, ref("field")) { $0.text = "new" }
    XCTAssertEqual(r["fallback"] as? String, "selected_text")
    XCTAssertEqual(r["method_used"] as? String, "ax")
    XCTAssertEqual(r["effect"] as? String, "changed")
    XCTAssertEqual(mac.values["field"], "new")
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("menu") || $0.hasPrefix("focus") })
  }

  func testARefusedSelectionWriteFallsBackToTheKeyboard() throws {
    mac.values["field"] = "old"
    mac.ignoreSetValue = true
    mac.menu = [(MenuShortcut(char: "A"), "Edit > Select All")]
    var replacedSelection = false
    mac.onPost = { [unowned self] ev in
      if case .key(let k) = ev, k.down, let s = k.unicode {
        if !replacedSelection { mac.values["field"] = s; replacedSelection = true }
        else { mac.values["field", default: ""] += s }
      }
    }
    let r = try act(.setValue, ref("field")) { $0.text = "x" }
    XCTAssertTrue(mac.log.contains("replace-selection field x"))
    XCTAssertTrue(mac.log.contains("menu Edit > Select All"))
    XCTAssertEqual(r["fallback"] as? String, "events")
    XCTAssertEqual(mac.values["field"], "x")
  }

  func testLineEndsAreNormalisedWhenReadingBack() throws {
    XCTAssertTrue(Runner<FakeMac>.sameText("a\r\nb\rc", "a\nb\nc"))
    XCTAssertFalse(Runner<FakeMac>.sameText("a\nb", "ab"))
    mac.storesNewlines = true
    mac.nodes["field"]!.actions = ["AXConfirm"]
    let r = try act(.setValue, ref("field")) { $0.text = "one\r\ntwo"; $0.confirm = true }
    XCTAssertEqual(r["confirmed"] as? String, "ax_confirm", "a field that stores \\n accepted the text")
    // The selection fallback counts a \r\n write that reads back as \n as landed.
    mac.values["field"] = "old"
    mac.ignoreSetValue = true
    mac.selectionResult = .ok
    let s = try act(.setValue, ref("field")) { $0.text = "x\ry" }
    XCTAssertEqual(s["fallback"] as? String, "selected_text")
    XCTAssertTrue(mac.posted.isEmpty)
  }

  // MARK: Review fixes

  func testNilWindowPasswordFieldIsRefusedOnPointClicks() throws {
    let pw = NodeInfo(role: "AXTextField", subrole: "AXSecureTextField", frame: f)
    mac.candidates = [("pw", pw, false, true, nil)]
    XCTAssertEqual(error { try self.act(.click, .point(CGPoint(x: 60, y: 60))) }?.extra["reason"] as? String, "secure_field")
    XCTAssertEqual(error { try self.act(.click, .point(CGPoint(x: 60, y: 60))) { $0.method = .event } }?.extra["reason"] as? String, "secure_field")
    XCTAssertTrue(mac.posted.isEmpty)
  }

  func testDeniedAndUnresponsiveReadsPreserveTheRef() throws {
    let r = ref("ok")
    mac.liveReadOverride["ok"] = .denied
    let denied = error { try self.act(.click, r) }
    XCTAssertEqual(denied?.code, .noGrant)
    XCTAssertEqual(denied?.retryable, false)
    mac.liveReadOverride["ok"] = .unresponsive
    let hung = error { try self.act(.click, r) }
    XCTAssertEqual(hung?.code, .timeout)
    XCTAssertEqual(hung?.retryable, true)
    mac.liveReadOverride["ok"] = nil
    XCTAssertNoThrow(try act(.click, r), "the ref was not dropped by transient or grant errors")
  }

  func testUnsupportedPressFallbackRefusesCoveredOrSecureTargets() throws {
    mac.axResult = .unsupported("web")
    let pw = NodeInfo(role: "AXTextField", subrole: "AXSecureTextField", frame: f)
    mac.candidates = [("pw", pw, false, true, 7)]
    XCTAssertEqual(error { try self.act(.click, self.ref("ok")) }?.extra["reason"] as? String, "secure_field")
    XCTAssertTrue(mac.posted.isEmpty)
    let cover = NodeInfo(role: "AXButton", label: "Cover", actions: ["AXPress"], frame: f)
    mac.candidates = [("cover", cover, false, false, 7)]
    XCTAssertEqual(error { try self.act(.click, self.ref("ok")) }?.code, .failed)
    XCTAssertTrue(mac.posted.isEmpty, "never clicks a different control covering the ref")
  }

  func testBlockedSessionMenuItemRefIsRefused() throws {
    mac.nodes["logout"] = NodeInfo(role: "AXMenuItem", label: "Log Out…", actions: ["AXPress"], frame: f,
                                   shortcut: MenuShortcut(char: "Q", modifiers: 1))
    let e = error { try self.act(.click, self.ref("logout")) }
    XCTAssertEqual(e?.code, .badRequest)
    XCTAssertEqual(e?.extra["reason"] as? String, "blocked_shortcut")
    XCTAssertFalse(mac.log.contains("perform logout AXPress"))
  }

  // MARK: Items of the app's menu bar

  /// The target app's menu bar (the Apple menu, and File with Close and an Export submenu in it) and a context menu,
  /// which hangs from the window and not from the bar.
  private func menuBar() {
    func add(_ e: String, _ role: String, _ label: String = "", under parent: String? = nil, actions: [String] = ["AXPress", "AXCancel"]) {
      mac.nodes[e] = NodeInfo(role: role, label: label, actions: actions, frame: f)
      mac.parents[e] = parent
    }
    add("bar", "AXMenuBar", actions: [])
    add("apple", "AXMenuBarItem", "Apple", under: "bar")
    add("appleMenu", "AXMenu", "Apple", under: "apple", actions: ["AXCancel"])
    add("restart", "AXMenuItem", "Restart…", under: "appleMenu")
    add("recent", "AXMenuItem", "Recent Items", under: "appleMenu")
    add("recentMenu", "AXMenu", "Recent Items", under: "recent", actions: ["AXCancel"])
    add("clear", "AXMenuItem", "Clear Menu", under: "recentMenu")
    add("file", "AXMenuBarItem", "File", under: "bar")
    add("fileMenu", "AXMenu", "File", under: "file", actions: ["AXCancel"])
    add("close", "AXMenuItem", "Close", under: "fileMenu")
    add("export", "AXMenuItem", "Export", under: "fileMenu")
    add("exportMenu", "AXMenu", "Export", under: "export", actions: ["AXCancel"])
    add("png", "AXMenuItem", "PNG", under: "exportMenu")
    add("text", "AXTextArea", actions: [])
    add("context", "AXMenu", under: "text", actions: ["AXCancel"])
    add("paste", "AXMenuItem", "Paste", under: "context")
  }

  func testAMenuBarCommandNeedsItsWindowToBeTheKeyWindow() throws {
    menuBar()
    _ = try act(.press, ref("close"))
    XCTAssertTrue(mac.log.contains("perform close AXPress"), "the target is its app's key window, so the command is its own")
    mac.log = []
    mac.keyWindow = 8   // another document is key: Close would close that one
    for op in [ActOp.press, .click, .action] {
      let e = error { try self.act(op, self.ref("close")) { $0.action = "press" } }
      XCTAssertEqual(e?.code, .needsForeground, op.rawValue)
      XCTAssertEqual(e?.retryable, true, "nothing left the helper")
      XCTAssertTrue(e?.detail.contains("a menu command would act there") == true, e?.detail ?? "no refusal")
      // A caller can tell this refusal from a disabled item by its reason, and is told the call that leads on.
      XCTAssertEqual(e?.extra["reason"] as? String, "key_window", op.rawValue)
      XCTAssertTrue(e?.detail.contains("act focus, method foreground") == true, e?.detail ?? "no refusal")
    }
    // The command at the end of a submenu is a command like any other.
    XCTAssertEqual(error { try self.act(.press, self.ref("png")) }?.code, .needsForeground)
    mac.keyWindow = nil   // the app does not say which window is key
    let unknown = error { try self.act(.press, self.ref("close")) }
    XCTAssertEqual(unknown?.code, .needsForeground)
    XCTAssertEqual(unknown?.extra["reason"] as? String, "key_window")
    XCTAssertTrue(unknown?.detail.contains("a menu command could act on another window") == true, unknown?.detail ?? "no refusal")
    // Such an app is taken at what is in front, as it is for foreground input: bringing the window forward is a way
    // on for it too. Its frontmost window, and only while it is the front app.
    mac.windows[8] = WindowInfo(id: 8, pid: 200, bundle: "com.example.target", app: "Target", title: "Harbour notes", frame: CGRect(x: 140, y: 140, width: 600, height: 400))
    mac.front = 200
    mac.frontToBack = [8, 7]
    XCTAssertEqual(error { try self.act(.press, self.ref("close")) }?.extra["reason"] as? String, "key_window", "another window of the app is in front of it")
    mac.front = 100
    mac.frontToBack = [7, 8]
    XCTAssertEqual(error { try self.act(.press, self.ref("close")) }?.extra["reason"] as? String, "key_window", "the app is in the background")
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("perform") }, "nothing was pressed")
    mac.front = 200
    _ = try act(.press, ref("close"))
    XCTAssertTrue(mac.log.contains("perform close AXPress"), "in front, with its window frontmost")
  }

  func testASecondDocumentWithTheKeyboardIsNoBlockerForAMenuCommandButAModalWindowIs() throws {
    menuBar()
    // As the helper lists them: the app's other document, in front of the target and holding the keyboard.
    let other = WindowInfo(id: 8, pid: 200, bundle: "com.example.target", app: "Target", title: "Harbour notes", frame: CGRect(x: 140, y: 140, width: 600, height: 400))
    mac.windows[8] = other
    mac.keyWindow = 8
    mac.blockerList = [Blocker(window: other, modal: false)]
    // For keys that window is where to act instead. For a command meant for this document that is no way on: the
    // other one only has to give the keyboard up, so the refusal names no blocker and says how.
    let keys = error { try self.act(.keys, nil) { $0.keys = try! Keys.parseSequence("return") } }
    XCTAssertEqual((keys?.extra["blocked_by"] as? JSON)?["window"] as? Int, 8)
    let command = error { try self.act(.press, self.ref("close")) }
    XCTAssertEqual(command?.code, .needsForeground)
    XCTAssertEqual(command?.extra["reason"] as? String, "key_window")
    XCTAssertNil(command?.extra["blocked_by"], command?.detail ?? "no refusal")
    XCTAssertEqual(command?.retryable, true, "with the window in front the command goes through")
    // A modal window takes the whole app's input: the way on is in it, for a command as for keys. It has the
    // keyboard in front as well, so this refusal is not to be sent again, and its reason says which of the two it is.
    let dialog = WindowInfo(id: 9, pid: 200, bundle: "com.example.target", app: "Target", title: "Save changes?", frame: CGRect(x: 200, y: 200, width: 300, height: 160))
    mac.windows[9] = dialog
    mac.keyWindow = 9
    mac.blockerList = [Blocker(window: dialog, modal: true), Blocker(window: other, modal: false)]
    let blocked = error { try self.act(.press, self.ref("close")) }
    XCTAssertEqual(blocked?.code, .needsForeground)
    XCTAssertEqual((blocked?.extra["blocked_by"] as? JSON)?["window"] as? Int, 9)
    XCTAssertEqual(blocked?.extra["reason"] as? String, "blocked")
    XCTAssertEqual(blocked?.retryable, false, "the dialog has the keyboard in front too")
    XCTAssertTrue(blocked?.detail.contains("act in window 9 instead") == true, blocked?.detail ?? "no refusal")
    // An app that does not say which window is key gets the same answer. The dialog stays in front of the window when
    // the window is brought forward, so that is no way on, and the refusal does not name it as one.
    mac.keyWindow = nil
    let unsaid = error { try self.act(.press, self.ref("close")) }
    XCTAssertEqual(unsaid?.code, .needsForeground)
    XCTAssertEqual(unsaid?.extra["reason"] as? String, "blocked")
    XCTAssertEqual((unsaid?.extra["blocked_by"] as? JSON)?["window"] as? Int, 9)
    XCTAssertEqual(unsaid?.retryable, false)
    XCTAssertEqual(unsaid?.detail, "window 9 \"Save changes?\" (Target) is a dialog in front of window 7; act in window 9 instead")
    // With no dialog in front of it, such an app is told how to go on, as before.
    mac.blockerList = [Blocker(window: other, modal: false)]
    let plain = error { try self.act(.press, self.ref("close")) }
    XCTAssertEqual(plain?.extra["reason"] as? String, "key_window")
    XCTAssertEqual(plain?.retryable, true)
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("perform") }, "nothing was pressed")
  }

  func testAReadOfTheMenuBarNamesTheDialogThatAPressWouldBeHeldBackFor() throws {
    menuBar()
    let target = try XCTUnwrap(mac.windows[7])
    let other = WindowInfo(id: 8, pid: 200, bundle: "com.example.target", app: "Target", title: "Harbour notes", frame: CGRect(x: 140, y: 140, width: 600, height: 400))
    let dialog = WindowInfo(id: 9, pid: 200, bundle: "com.example.target", app: "Target", title: "Save changes?", frame: CGRect(x: 200, y: 200, width: 300, height: 160))
    mac.windows[8] = other
    mac.windows[9] = dialog
    // The window has the keyboard, so a command acts on it, whatever stands in front of it.
    mac.blockerList = [Blocker(window: dialog, modal: true)]
    XCTAssertNil(runner.dialogHoldingMenuCommands(target), "a window at the modal level that does not have the keyboard holds no command back")
    XCTAssertTrue(runner.menuBarReadFields(target, menubar: true, ref: nil).isEmpty, "and the read's reply names none")
    _ = error { try self.act(.press, self.ref("close")) }
    XCTAssertTrue(mac.log.contains("perform close AXPress"), "and the press is not held back")
    // Another document has the keyboard: the window in front is all that is missing, and no dialog is named.
    mac.keyWindow = 8
    mac.blockerList = [Blocker(window: other, modal: false)]
    XCTAssertNil(runner.dialogHoldingMenuCommands(target))
    // A dialog of the app has it: the read names the window a press is refused for.
    mac.keyWindow = 9
    mac.blockerList = [Blocker(window: dialog, modal: true), Blocker(window: other, modal: false)]
    XCTAssertEqual(runner.dialogHoldingMenuCommands(target), Blocker(window: dialog, modal: true))
    // The reply to a read of the menu bar carries it as `blocked_by`, in the shape a refused press has it in. A read
    // under a ref is of one menu, and a read of the window is not of its menu bar: neither says it.
    let fields = runner.menuBarReadFields(target, menubar: true, ref: nil)
    XCTAssertEqual(Array(fields.keys), ["blocked_by"])
    let named = try XCTUnwrap(fields["blocked_by"] as? JSON)
    XCTAssertEqual([named["window"] as? Int, named.count], [9, 3])
    XCTAssertEqual([named["title"] as? String, named["app"] as? String], ["Save changes?", "Target"])
    XCTAssertTrue(runner.menuBarReadFields(target, menubar: true, ref: "e3").isEmpty)
    XCTAssertTrue(runner.menuBarReadFields(target, menubar: false, ref: nil).isEmpty)
    XCTAssertEqual((error { try self.act(.press, self.ref("close")) }?.extra["blocked_by"] as? JSON)?["window"] as? Int, 9)
    // The same for an app that does not say which window is key, unless the window is the frontmost one of the app
    // in front: there a command acts on it.
    mac.keyWindow = nil
    XCTAssertEqual(runner.dialogHoldingMenuCommands(target)?.window.id, 9)
    mac.front = 200
    mac.frontToBack = [7, 9, 8]
    XCTAssertNil(runner.dialogHoldingMenuCommands(target))
    // The menu bar's own window is no app's: nothing is asked of it.
    mac.keyWindow = 9
    let bar = WindowInfo(id: 30, pid: 439, bundle: "", app: "Window Server", title: "Menubar", frame: CGRect(x: 0, y: 0, width: 3008, height: 30), systemChrome: true)
    XCTAssertNil(runner.dialogHoldingMenuCommands(bar))
  }

  func testTheKeyWindowCheckIsForCommandsOfTheMenuBarOnly() throws {
    menuBar()
    mac.keyWindow = 8
    // Opening a menu from the bar acts on no document. Neither does opening a submenu, or cancelling.
    _ = try act(.press, ref("file"))
    XCTAssertTrue(mac.log.contains("perform file AXPress"))
    _ = try act(.press, ref("export"))
    XCTAssertTrue(mac.log.contains("perform export AXPress"))
    _ = try verb("close", "cancel")
    XCTAssertTrue(mac.log.contains("perform close AXCancel"))
    // A context menu is the window's own.
    _ = try act(.press, ref("paste"))
    XCTAssertTrue(mac.log.contains("perform paste AXPress"))
    // A foreground act brings the window forward itself, which makes it the key window.
    try leases.set(Lease(id: "F", agent: Agent(name: "clara", colour: "#0a0"), window: nil, expires: t0.addingTimeInterval(60)))
    XCTAssertEqual(try act(.click, ref("close")) { $0.method = .foreground }["method_used"] as? String, "foreground")
  }

  func testAMenuBarCommandIsPressedOnceItsWindowCameForwardInTheSameHold() throws {
    menuBar()
    // The app is in front with another of its documents as the key window: that is where the person is.
    mac.windows[8] = WindowInfo(id: 8, pid: 200, bundle: "com.example.target", app: "Target", title: "Harbour notes", frame: CGRect(x: 140, y: 140, width: 600, height: 400))
    mac.front = 200
    mac.keyWindow = 8
    let refused = { self.error { try self.act(.press, self.ref("close")) }?.extra["reason"] as? String }
    XCTAssertEqual(refused(), "key_window", "on its own the press would close the other document")
    // The way on that the refusal names, as a batch that holds the foreground sends it: one foreground lease, the
    // window brought forward under it, then the same press.
    try runner.setForegroundLease(Lease(id: "F", agent: Agent(name: "clara", colour: "#0a0"), window: nil, expires: t0.addingTimeInterval(60)), prompt: false)
    XCTAssertEqual(try act(.focus, nil) { $0.method = .foreground }["took_focus"] as? Bool, false, "the app was in front already")
    XCTAssertEqual(mac.keyWindow, 7, "the window is its app's key window while the foreground is held")
    _ = try act(.press, ref("close"))
    XCTAssertEqual(mac.log.filter { $0.hasPrefix("perform") }, ["perform close AXPress"], "pressed once, for the window it was meant for")
    // The hold ends: the other document has the keyboard again, and a press on its own is refused as it was before.
    XCTAssertEqual(runner.foregroundEnded(try XCTUnwrap(leases.clear("F"))), true)
    XCTAssertEqual(mac.keyWindow, 8, "the document the person was in is the key window again")
    XCTAssertEqual(refused(), "key_window", "the hold was what let the press through")
    XCTAssertEqual(mac.log.filter { $0.hasPrefix("perform") }.count, 1)
  }

  func testNothingInTheAppleMenuIsPressedByRef() throws {
    menuBar()
    try leases.set(Lease(id: "F", agent: Agent(name: "clara", colour: "#0a0"), window: nil, expires: t0.addingTimeInterval(60)))
    // Restart has no shortcut for the session shortcut check to catch. Where it sits is what refuses it.
    let presses: [(String, ActOp, InputMethod)] = [
      ("restart", .press, .auto), ("restart", .click, .ax), ("restart", .action, .auto), ("restart", .click, .foreground),
      ("clear", .press, .auto), ("apple", .press, .auto),
    ]
    for (element, op, method) in presses {
      let e = error { try self.act(op, self.ref(element)) { $0.action = "press"; $0.method = method } }
      XCTAssertEqual(e?.code, .badRequest, "\(element) \(op.rawValue) \(method.rawValue)")
      XCTAssertEqual(e?.extra["reason"] as? String, "apple_menu", element)
      XCTAssertEqual(e?.retryable, false)
    }
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("perform") || $0.hasSuffix("event") || $0.hasPrefix("activate") }, mac.log.joined(separator: ", "))
    // Closing it is always allowed: cancel is on the menu, not on an item.
    _ = try verb("appleMenu", "cancel")
    XCTAssertTrue(mac.log.contains("perform appleMenu AXCancel"))
  }

  func testTheAppleMenuIsRefusedExactlyWhereDescribeNamesIt() throws {
    menuBar()
    // What a classifier is shown as menuPath and what the press is refused by are one read of the item's ancestors.
    for element in ["apple", "restart", "clear", "file", "close", "png", "paste"] {
      var request = ActRequest(op: .press, window: 7)
      request.target = ref(element)
      request.lease = "L"
      let path = try XCTUnwrap(try runner.describe(request)["menuPath"] as? [String], element)
      let refused = error { try self.runner.act(request) }?.extra["reason"] as? String == "apple_menu"
      XCTAssertEqual(refused, path.first == "Apple", "\(element): \(path.joined(separator: " > "))")
    }
    var request = ActRequest(op: .press, window: 7)
    request.target = ref("clear")
    XCTAssertEqual(try runner.describe(request)["menuPath"] as? [String], ["Apple", "Recent Items", "Clear Menu"])
    // An item whose menu cannot be read is not pressed on the chance that it is some other menu.
    mac.nodes["recentMenu"] = nil
    let e = error { try self.act(.press, self.ref("clear")) }
    XCTAssertEqual(e?.code, .staleRef)
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("perform clear") })
  }

  /// The Apple menu is the first item of the app's menu bar, whatever it is titled: on a Mac that titles it
  /// otherwise, nothing in the bar is titled "Apple", and the menu is refused by where it stands.
  func testTheFirstItemOfTheMenuBarIsRefusedByRefWhateverItsTitle() throws {
    menuBar()
    mac.nodes["apple"]!.label = "Orchard"
    mac.nodes["appleMenu"]!.label = "Orchard"
    try leases.set(Lease(id: "F", agent: Agent(name: "clara", colour: "#0a0"), window: nil, expires: t0.addingTimeInterval(60)))
    let presses: [(String, ActOp, InputMethod)] = [
      ("restart", .press, .auto), ("restart", .click, .ax), ("restart", .action, .auto), ("restart", .click, .foreground),
      ("clear", .press, .auto), ("apple", .press, .auto),
    ]
    for (element, op, method) in presses {
      let e = error { try self.act(op, self.ref(element)) { $0.action = "press"; $0.method = method } }
      XCTAssertEqual(e?.code, .badRequest, "\(element) \(op.rawValue) \(method.rawValue)")
      XCTAssertEqual(e?.extra["reason"] as? String, "apple_menu", element)
      XCTAssertEqual(e?.retryable, false)
      XCTAssertEqual(e?.extra["input_sent"] as? Bool, false, element)
    }
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("perform") || $0.hasSuffix("event") || $0.hasPrefix("activate") }, mac.log.joined(separator: ", "))
    // The refusal says which item was taken for the Apple menu, and why.
    XCTAssertEqual(error { try self.act(.press, self.ref("restart")) }?.detail,
                   "the first item of Target's menu bar (\"Orchard\") is the Apple menu, whatever it is titled: it is the Mac's (Restart, Shut Down, Log Out), and nothing in it is pressed by ref")
    // Closing it is always allowed, as it is for one titled "Apple".
    _ = try verb("appleMenu", "cancel")
    XCTAssertTrue(mac.log.contains("perform appleMenu AXCancel"))
  }

  /// Only the first item is taken for the Apple menu by where it stands. The second is the app's own menu, whatever
  /// it is titled, and so is what is under it.
  func testTheSecondItemOfTheMenuBarIsTheAppsOwnWhateverItsTitle() throws {
    menuBar()
    mac.nodes["apple"]!.label = "Orchard"
    for title in ["File", "Orchard", ""] {
      mac.nodes["file"]!.label = title
      mac.log = []
      _ = try act(.press, ref("file"))
      _ = try act(.press, ref("close"))
      XCTAssertTrue(mac.log.contains("perform file AXPress"), title)
      XCTAssertTrue(mac.log.contains("perform close AXPress"), title)
    }
    // A menu titled "Apple" that does not stand first is refused as it was: the title still counts.
    mac.nodes["file"]!.label = "Apple"
    mac.log = []
    XCTAssertEqual(error { try self.act(.press, self.ref("close")) }?.extra["reason"] as? String, "apple_menu")
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("perform") })
    mac.nodes["file"]!.label = "File"

    // For what is no item of a menu bar no app is asked: a button, and an item of a context menu.
    let asked = mac.firstItemAsked
    _ = try act(.press, ref("ok"))
    _ = try act(.press, ref("paste"))
    XCTAssertEqual(mac.firstItemAsked, asked)
  }

  /// Where the app names no menu bar, no item stands first in it, and the title is all there is to go by, as it was
  /// before the place was asked: an item titled "Apple" is refused all the same, and the others are the app's own.
  func testAnAppThatNamesNoMenuBarLeavesTheTitleToGoBy() throws {
    menuBar()
    mac.noMenuBar = true
    for element in ["restart", "clear", "apple"] {
      XCTAssertEqual(error { try self.act(.press, self.ref(element)) }?.extra["reason"] as? String, "apple_menu", element)
    }
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("perform") })
    _ = try act(.press, ref("close"))
    XCTAssertTrue(mac.log.contains("perform close AXPress"))
  }

  /// An app that did not answer which item stands first in its menu bar may have a menu bar all the same. It is not
  /// taken for an app that names none: an item that is not titled "Apple" cannot be told from the Apple menu then,
  /// so the act is refused with nothing sent, and the same call is taken once the app answers.
  func testAMenuBarThatDidNotAnswerIsNotTakenForNoMenuBar() throws {
    menuBar()
    mac.nodes["apple"]!.label = "Orchard"
    mac.silentBar = true
    let presses: [(String, ActOp, InputMethod)] = [
      ("restart", .press, .auto), ("apple", .press, .auto), ("close", .press, .auto), ("close", .click, .ax), ("close", .action, .auto),
      ("file", .press, .auto),
    ]
    for (element, op, method) in presses {
      let e = error { try self.act(op, self.ref(element)) { $0.action = "press"; $0.method = method } }
      XCTAssertEqual(e?.code, .failed, "\(element) \(op.rawValue) \(method.rawValue)")
      XCTAssertEqual(e?.extra["reason"] as? String, "menu_unknown", element)
      XCTAssertEqual(e?.retryable, true, "nothing left the helper: \(element)")
      XCTAssertEqual(e?.extra["input_sent"] as? Bool, false, element)
    }
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("perform") || $0.hasSuffix("event") || $0.hasPrefix("activate") }, mac.log.joined(separator: ", "))
    XCTAssertEqual(error { try self.act(.press, self.ref("close")) }?.detail,
                   "the app did not answer which item stands first in its menu bar, so the Apple menu could not be told from the app's own menus and nothing was pressed; the app may be busy, so send the call again")
    // An item that its title names as the Apple menu is refused as that, and the app is not asked for it.
    mac.nodes["apple"]!.label = "Apple"
    let asked = mac.firstItemAsked
    XCTAssertEqual(error { try self.act(.press, self.ref("restart")) }?.extra["reason"] as? String, "apple_menu")
    XCTAssertEqual(mac.firstItemAsked, asked)
    // Closing a menu is no press in it, and is allowed.
    _ = try verb("fileMenu", "cancel")
    XCTAssertTrue(mac.log.contains("perform fileMenu AXCancel"))
    // Once the app answers, the same call is taken.
    mac.silentBar = false
    _ = try act(.press, ref("close"))
    XCTAssertTrue(mac.log.contains("perform close AXPress"))
  }

  /// A menu bar that a page draws inside a window is not the app's. Its first menu is the page's own, and so is
  /// what is under it: the bar that is asked for its first item is the one the app names as its menu bar.
  func testTheFirstMenuOfABarDrawnInsideAWindowIsNotTheAppleMenu() throws {
    menuBar()
    mac.nodes["pagebar"] = NodeInfo(role: "AXMenuBar", frame: f)
    mac.nodes["routes"] = NodeInfo(role: "AXMenuBarItem", label: "Routes", actions: ["AXPress", "AXCancel"], frame: f)
    mac.nodes["routesMenu"] = NodeInfo(role: "AXMenu", label: "Routes", actions: ["AXCancel"], frame: f)
    mac.nodes["islay"] = NodeInfo(role: "AXMenuItem", label: "Islay", actions: ["AXPress", "AXCancel"], frame: f)
    mac.parents["routes"] = "pagebar"
    mac.parents["routesMenu"] = "routes"
    mac.parents["islay"] = "routesMenu"
    XCTAssertEqual(mac.children("pagebar").first, "routes", "it stands first in the page's bar")
    for element in ["routes", "islay"] {
      _ = try act(.press, ref(element))
      XCTAssertTrue(mac.log.contains("perform \(element) AXPress"), element)
    }
    XCTAssertEqual(mac.firstItemAsked, ["routes", "routes"], "the app was asked, and its menu bar starts with another item")
  }

  /// A status item is not in the bar an app's menus are in: it hangs from the bar of the app's status items, and is
  /// reached through the menu bar's own window. The first of that bar is not the Apple menu, and neither is what its
  /// menu holds. The app that is asked for its menu bar is the status item's own, not the one of the window it was
  /// reached through.
  func testAStatusItemThatStandsFirstInItsOwnBarIsNotTheAppleMenu() throws {
    menuBar()
    mac.windows[30] = WindowInfo(id: 30, pid: 439, bundle: "", app: "Window Server", title: "Menubar",
                                 frame: CGRect(x: 0, y: 0, width: 3008, height: 30), systemChrome: true)
    try leases.set(Lease(id: "M", agent: Agent(name: "clara", colour: "#0a0"), window: 30, expires: t0.addingTimeInterval(60)))
    mac.nodes["extras"] = NodeInfo(role: "AXMenuBar")
    mac.nodes["sailings"] = NodeInfo(role: "AXMenuBarItem", subrole: "AXMenuExtra", label: "Sailings", actions: ["AXPress"],
                                     frame: CGRect(x: 2800, y: 0, width: 22, height: 30))
    mac.nodes["sailingsMenu"] = NodeInfo(role: "AXMenu", actions: ["AXCancel"], frame: CGRect(x: 2700, y: 30, width: 200, height: 60))
    mac.nodes["next"] = NodeInfo(role: "AXMenuItem", label: "Next Sailing", actions: ["AXPress"], frame: CGRect(x: 2700, y: 34, width: 200, height: 22))
    mac.parents["sailings"] = "extras"
    mac.parents["sailingsMenu"] = "sailings"
    mac.parents["next"] = "sailingsMenu"
    mac.owners = ["sailings": 200, "sailingsMenu": 200, "next": 200]
    XCTAssertEqual(mac.children("extras").first, "sailings", "it stands first in its own bar")
    runner.refs.observe(30, size: mac.windows[30]!.frame.size)
    for element in ["sailings", "next"] {
      var a = ActRequest(op: .press, window: 30); a.lease = "M"; a.target = .ref(runner.refs.ref(for: element, window: 30))
      _ = try sentChecked(runner, mac, a)
      XCTAssertTrue(mac.log.contains("perform \(element) AXPress"), element)
    }
    XCTAssertEqual(mac.firstItemAsked, ["sailings", "sailings"], "the status item's app was asked, and its menu bar starts with another item")
  }

  func testUntargetedPrintableKeysStopInPasswordFieldWhileEscapeWorks() throws {
    mac.focusedSecure = { true }
    let e = error { try self.act(.keys, nil) { $0.keys = [try! Keys.parseCombo("a")] } }
    XCTAssertEqual(e?.extra["reason"] as? String, "secure_field")
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertNoThrow(try act(.keys, nil) { $0.keys = [try! Keys.parseCombo("escape")] })
    XCTAssertFalse(mac.posted.isEmpty)
  }

  func testOffWindowRefIsRefusedForPointerEvents() throws {
    mac.nodes["off"] = NodeInfo(role: "AXButton", label: "Off", frame: CGRect(x: 900, y: 900, width: 40, height: 20))
    XCTAssertEqual(error { try self.act(.click, self.ref("off")) { $0.method = .event } }?.code, .badRequest)
    XCTAssertEqual(error { try self.act(.drag, self.ref("ok")) { $0.method = .event; $0.to = self.ref("off") } }?.code, .badRequest)
    XCTAssertTrue(mac.posted.isEmpty)
  }
}
