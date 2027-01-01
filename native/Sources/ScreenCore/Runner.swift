// The act path: checks, method choice, the agent's cursor, input with cancellation when the user touches the window,
// focus restore, and the effect check for point clicks. The platform is an adapter, so this runs under test with fakes.
import ApplicationServices
import CoreGraphics
import Foundation

public struct WindowInfo: Equatable {
  public var id: UInt32
  public var pid: Int32
  public var bundle: String
  /// One of the privacy consent prompts. The TypeScript side derives its list (`CONSENT_BUNDLE_IDS`) from the
  /// blocker table, and a test there reads this case line, so neither side can add a prompt app alone.
  var consentPrompt: Bool {
    switch bundle.lowercased() {
    case "com.apple.usernotificationcenter", "com.apple.accessibility.universalaccessauthwarn": return true
    default: return false
    }
  }
  public var app: String
  public var title: String
  public var frame: CGRect      // global points
  public var onscreen: Bool
  public var minimized: Bool
  /// System chrome (the Dock, the menu bar, a status item) rather than an app's own window: always over the app
  /// windows, never activated or raised, and its elements belong to no accessibility window.
  public var systemChrome: Bool
  /// The window-server layer it is drawn at: 0 for an ordinary window and for a sheet, 3 for a floating panel, 8 for
  /// a modal panel or an alert, 101 for a pop-up menu. A listing says it when it is not 0, which is what tells two
  /// windows with no title apart.
  public var layer: Int
  public init(id: UInt32, pid: Int32, bundle: String, app: String, title: String = "", frame: CGRect,
              onscreen: Bool = true, minimized: Bool = false, systemChrome: Bool = false, layer: Int = 0) {
    self.id = id; self.pid = pid; self.bundle = bundle; self.app = app; self.title = title; self.frame = frame
    self.onscreen = onscreen; self.minimized = minimized; self.systemChrome = systemChrome; self.layer = layer
  }

  /// The window as `windows` lists it and `window_info` returns it, so the two never differ in shape. `display` is
  /// the display holding most of it, `front` whether it is the window in front, `heldBy` the agent leasing it,
  /// `panelFor` the app an Open or Save panel is shown for (Stacking.panelHost).
  /// `openedBy` is the mark of the agent that opened the window itself (WindowLedger.mark), when one did.
  public func listing(display: UInt32?, front: Bool, heldBy: String?, panelFor: String? = nil, openedBy: String? = nil) -> JSON {
    var j: JSON = ["window": Int(id), "pid": Int(pid), "bundle": bundle, "app": app, "title": title, "frame": rectJSON(frame),
                   "display": Int(display ?? 0), "front": front, "minimized": minimized, "onscreen": onscreen]
    if systemChrome { j["system_chrome"] = true }
    if layer != 0 { j["layer"] = layer }
    if let heldBy { j["held_by"] = heldBy }
    if let openedBy { j["opened_by"] = openedBy }
    if let panelFor, bundle == Stacking.openSavePanelBundle { j["panel_for"] = panelFor }
    return j
  }
}

/// The user's answer to an agent asking for the foreground while they are at the Mac.
public enum ForegroundDecision: Equatable {
  /// This lease only.
  case allowOnce
  /// This lease, and the same agent's requests for this many seconds, without asking again.
  case allowTimed(TimeInterval)
  case deny
  /// The user did not answer in time.
  case timeout
}

/// Whether a window or the session can be acted in, as the macOS adapter reads it.
public enum Liveness {
  /// A closed browser window can stay in the window server's list, off screen. One that is off screen and not
  /// minimized counts as open only while its app has an accessibility window with its id (when that can be asked).
  public static func zombie(onscreen: Bool, minimized: Bool, axTrusted: Bool, hasAXWindow: () -> Bool) -> Bool {
    !onscreen && !minimized && axTrusted && !hasAXWindow()
  }
  /// Locked, asleep, or another user at the screen (Fast User Switching): nothing can be checked, so nothing is done.
  public static func locked(screenLocked: Bool, asleep: Bool, offConsole: Bool) -> Bool { screenLocked || asleep || offConsole }
  /// The lock state CGSessionCopyCurrentDictionary gives: (screen locked, another user at the screen).
  /// kCGSessionOnConsoleKey is the string "kCGSSessionOnConsoleKey".
  public static func session(_ d: [String: Any]?) -> (screenLocked: Bool, offConsole: Bool) {
    (d?["CGSSessionScreenIsLocked"] as? Bool == true, d?["kCGSSessionOnConsoleKey"] as? Bool == false)
  }
}

public enum MouseKind: Equatable { case move, down, up, drag }

public enum InputEvent: Equatable {
  case mouse(MouseKind, Button, global: CGPoint, local: CGPoint, clickState: Int, flags: CGEventFlags)
  case scroll(dx: Int32, dy: Int32, unit: ScrollUnit, global: CGPoint, local: CGPoint)
  case key(KeyEventSpec)
}

/// Result of reading a live element's attributes: distinguishes a vanished element from revoked Accessibility or a
/// hung app, so a ref is only dropped when the element itself is gone.
public enum ElementRead { case ok(NodeInfo), gone, denied, unresponsive }

/// An accessibility call's result. `unsupported`: certainly not delivered, so a fallback is safe. `failed`: it may have
/// happened (kAXErrorFailure, cannotComplete), so nothing is sent again. `stillRunning`: it has not returned yet.
/// One `unsupported` was delivered: a write the app answered with ok and did not show (answeredNotShown). The
/// fallback is as safe after it, and it counts as input that went.
public enum AXOutcome: Equatable { case ok, unsupported(String), failed(String), stillRunning }

/// A table may reuse the very same row objects after a sort. Keep their visible
/// cell text by value, for comparison only. It never goes in the receipt.
public struct ColumnHeaderState<Element: Hashable>: Equatable {
  public let direction: String?
  public let rows: [Element]
  public let rowText: [[String]]?
  public init(direction: String? = nil, rows: [Element] = [], rowText: [[String]]? = nil) {
    self.direction = direction; self.rows = rows; self.rowText = rowText
  }

  func effect(after: Self) -> Effect {
    // Some headers expose neither a sort attribute nor any sample to compare.
    if direction == nil && rows.isEmpty && (rowText?.isEmpty ?? true) { return .unknown }
    if direction != after.direction { return .changed }
    // Equal unknown indicators can still hide a row reorder.
    if let direction, direction != "AXUnknownSortDirection" { return .noEffect }
    // A header with no observable sort state gives no reason to repeat the press.
    if rows.isEmpty && (rowText?.isEmpty ?? true) { return .unknown }
    if rows.isEmpty != after.rows.isEmpty { return .unknown }
    if rows != after.rows { return .changed }
    guard let rowText, let other = after.rowText else { return rowText == after.rowText ? .noEffect : .unknown }
    return rowText == other ? .noEffect : .changed
  }
}

/// Everything the runner needs from macOS.
public protocol Platform: AnyObject {
  associatedtype Element: Hashable
  func documentHost(_ w: WindowInfo) -> String?
  func policyHit(_ w: WindowInfo, at point: CGPoint) -> (element: Element, labels: [String])?
  func window(_ id: UInt32) -> WindowInfo?
  func topWindow(at global: CGPoint) -> WindowInfo?
  func pointerWindow(at global: CGPoint) -> WindowInfo?
  /// Other apps' on-screen windows that overlap `w` and are in front of it (or, with `behind`, behind it), for telling
  /// whether an action raised it over them. Empty when `w` is not on screen.
  func overlapping(_ w: WindowInfo, behind: Bool) -> Set<UInt32>
  func isLocked() -> Bool
  func isHidden(bundle: String) -> Bool

  func info(_ e: Element) -> NodeInfo?          // nil when the element is gone
  /// Live read of an element for ref verification, preserving grant/timeout failures.
  func liveInfo(_ e: Element) -> ElementRead
  func perform(_ e: Element, action: String, timeout: TimeInterval) -> AXOutcome
  /// Writes AXValue typed for the element: 1 or 0 for a checkbox, a number for a slider, text otherwise.
  func setValue(_ e: Element, _ s: String) -> AXOutcome
  /// The same write as the other kind of value where a control can take two (a number input's text for its number,
  /// ValueCoercion.coerce); unsupported where it takes one.
  func setValue(_ e: Element, _ s: String, otherKind: Bool) -> AXOutcome
  func insertText(_ e: Element, _ s: String) -> AXOutcome
  func setAttribute(_ e: Element, _ name: String, _ v: AXAttrValue) -> AXOutcome
  func setFocused(_ e: Element) -> Bool
  func setSelected(_ e: Element) -> Bool
  /// The element's value; nil for a secure field.
  func value(_ e: Element) -> String?
  /// The text selected in a field, empty when only a caret is there; nil when it cannot be read. Never asked of a
  /// secure field. Read before keys go, to tell text typed over an identical selection from keys that were dropped.
  func selectedText(_ e: Element) -> String?
  /// Writes a caret after the last character of a field's text through accessibility: true when the app took the
  /// write. Where the field then reports its caret is read apart (caretAtEnd), since an app can show it a moment
  /// later. Never asked of a secure field.
  func caretToEnd(_ e: Element) -> Bool
  /// Whether a field reports its caret after the last character of its text, with nothing selected. False for a
  /// field that reports no selected range. Never asked of a secure field.
  func caretAtEnd(_ e: Element) -> Bool
  /// Writes the whole of a field's text as its selected range through accessibility: true when the app took the
  /// write. What the field reports afterwards is read apart (selectionCovers), since an app can show it a moment
  /// later. Never asked of a secure field.
  func selectWholeText(_ e: Element) -> Bool
  /// Value (never a secure field's), selected, expanded and focused, for the before-and-after check; nil when gone.
  func state(_ e: Element) -> AXState?
  func columnHeader(_ e: Element) -> ColumnHeaderState<Element>?
  func parent(_ e: Element) -> Element?
  /// An element's role and frame and nothing else, for a walk up its parents; nil when it is gone or does not answer.
  func box(_ e: Element) -> (role: String, frame: CGRect?)?
  func children(_ e: Element) -> [Element]
  /// The elements a control names as its own though they sit elsewhere: a combo box's list (aria-controls, aria-owns).
  func linkedElements(_ e: Element) -> [Element]
  /// Whether a list says that it keeps several choices at once (AXIsMultiSelectable). In such a list a row that
  /// reads selected is a choice, and a press on it takes that choice out. Nil where the app does not say.
  func keepsSeveralChoices(_ e: Element) -> Bool?
  /// Role, name and children in one read, for a wide look through a page; nil when the element is gone. The name is
  /// the title or description, or a static text's string: never the value of a field.
  func glance(_ e: Element) -> (role: String, name: String, children: [Element])?
  /// Selects `child` through its table, outline or list's selected rows or children.
  func selectChild(_ child: Element, in parent: Element) -> AXOutcome
  /// The menu the app has open for `window` (a context menu or pop-up button's menu), or nil.
  func openMenu(window: WindowInfo) -> Element?
  /// Candidates under a global point in the app: hit element, descendants, ancestors.
  func pickCandidates(pid: Int32, at global: CGPoint) -> [(element: Element, info: NodeInfo, selectable: Bool, focusable: Bool, window: UInt32?)]

  func post(_ e: InputEvent, pid: Int32, window: WindowInfo, foreground: Bool)
  /// Status items and their menus can belong to a different process from the strip.
  func elementPid(_ e: Element) -> Int32?
  func isMenuBar(_ w: WindowInfo) -> Bool
  func appIdentity(pid: Int32) -> (app: String, bundle: String)?
  func focusedPid() -> Int32?
  /// The app's own focused (key) window, which receives key events posted to the process; nil if unknown.
  func focusedWindow(pid: Int32) -> UInt32?
  /// The process's first visible app window in window-server order, independent of AX focus.
  func frontmostWindow(pid: Int32) -> UInt32?
  /// True when the app's focused window is `w` itself or an attached sheet owned by `w`.
  func ownsFocusedWindow(_ w: WindowInfo) -> Bool
  /// What the app says about its keyboard focus by window, for an app that names no focused window: the window of
  /// its focused element, its focused and main windows, and its windows on screen (KeyTarget.resolve).
  func keyFocus(pid: Int32) -> KeyFocus
  func activate(pid: Int32) -> Bool
  func raise(window: WindowInfo) -> Bool
  func pointer() -> CGPoint
  func warp(_ p: CGPoint)

  /// A small grayscale capture of the window, and a colour one (Effect.rgbRegionBytes of RGB) of the area around a
  /// window-local point, for the effect check. A grayscale region is compared as one.
  func effectProbe(window: WindowInfo, around local: CGPoint) -> (thumb: [UInt8], region: [UInt8])?
  /// Shows the agent's cursor for an action. `global` nil is an action with no point (typing, keys): the cursor stays
  /// where it is rather than travelling to the window's middle.
  func glide(agent: Agent, window: WindowInfo, to global: CGPoint?, label: String)
  func finishCursor(agent: Agent, interrupted: Bool)
  func pause(_ seconds: Double)

  /// True when the app's focused element is a password field, for stopping typing before it reaches one.
  func isFocusedSecure(pid: Int32) -> Bool
  /// True when the element sits inside a browser's web area, where AXShowMenu opens the page's context menu.
  func isInsideWebArea(_ e: Element) -> Bool
  /// True when the element sits in the file list of an Open panel whose own button is disabled and whose list does
  /// not have the keyboard. Safari's panel shows a row as selected then and takes no notice of it.
  func openPanelIgnores(_ e: Element) -> Bool
  /// Before an act looks its target up in `w`: a Chromium or Electron app is asked for its pages again when it has
  /// stopped giving them to accessibility, and the page is waited for within a bound (WebContentGate.look). Any
  /// other app is left alone. True when a page was waited for, so that the act looks at its window again.
  func askForWebContent(in w: WindowInfo) -> Bool
  /// Why the page of `w` is not in its accessibility tree now, as far as that can be known (WebContent.missing):
  /// the window is a Chromium browser's or an Electron app's and its tree holds no page, right after the app was
  /// asked (`settling`: what askForWebContent answered for this act) or while the window is not showing. Nil for a
  /// window that has its page, for one that shows and may never have had one, and for any other app. Asked before
  /// text is sent to wherever the keyboard is: with the page out of the tree, what has the keyboard cannot be read.
  func missingPage(in w: WindowInfo, settling: Bool) -> WebContent.Missing?
  /// True when the element names `attribute` among its own. Asked for AXExpanded outright, WebKit answers "not
  /// expanded" for any element, so only one that lists it says whether it is open.
  func listsAttribute(_ e: Element, _ attribute: String) -> Bool
  /// isInsideWebArea with a walk that failed kept apart, and followed to the top of the tree (PageWalk.inPage): nil
  /// when the app did not answer for what the element is inside, so that it is not known to be in a page or out
  /// of one.
  func webAreaAbove(_ e: Element) -> Bool?
  /// listsAttribute with a list that did not come kept apart (AttributeNames.hold): nil then.
  func attributeListed(_ e: Element, _ attribute: String) -> Bool?

  /// Presses the app's enabled menu item whose key equivalent `combo` is, through accessibility, and returns its path
  /// ("Edit > Select All"); nil when no menu item has it (a Chromium shortcut, a key no menu lists), and when the
  /// menu bar was not read to the end (MenuShortcuts.search).
  ///
  /// `before` is asked once the search has found the item, and the item is pressed right after it. The search of a
  /// slow menu bar takes seconds, so what an act asks before it sends anything is asked there again, of the moment
  /// of the press and not of the moment the search began (Runner.beforeMenuPress). What it throws is thrown on, and
  /// nothing was pressed. It is not asked where there is no item to press.
  func triggerMenuShortcut(pid: Int32, combo: Keys.Combo, before press: () throws -> Void) throws -> String?
  /// A guarded command must match the actual enabled menu item at dispatch.
  func triggerMenuShortcut(pid: Int32, combo: Keys.Combo, matching path: String, before press: () throws -> Void) throws -> String?
  /// Includes disabled equivalents. Only a combination that no menu lists can use window events directly: a menu
  /// bar that was not read to the end may list it.
  func menuEquivalent(pid: Int32, combo: Keys.Combo) -> MenuEquivalent
  /// The first item of the menu bar of the app that `item` belongs to, the bar that app names as its menu bar: the
  /// Apple menu, whatever it is titled. Not an item of the bar its status items hang from. The app is the one the
  /// element itself belongs to, whichever window it was reached through. `item` is nil for an app that names no
  /// menu bar and for one that did not answer, and `answered` tells the two apart: an app too busy to say may have
  /// a menu bar all the same. It has no default, so that no platform leaves the Apple menu to its title alone
  /// unasked.
  func firstMenuBarItem(appOf item: Element) -> (item: Element?, answered: Bool)
  /// Copies `text` to the pasteboard, presses Edit > Paste, and restores the prior pasteboard. Never called for secure fields.
  ///
  /// `before` is asked with the text on the pasteboard and the item found, and the item is pressed right after it,
  /// as for a shortcut's menu item: the searches of the menu bar and the staging of the text take time. What it
  /// throws is thrown on once the pasteboard is put back, and nothing was pasted.
  func pasteText(_ text: String, pid: Int32, before press: () throws -> Void) throws -> String?
  func pasteText(_ text: String, pid: Int32, restoration: (String) -> Void, before press: () throws -> Void) throws -> String?
  /// As above, for an act that reads what its paste did. `landed` is asked once the item was pressed, with the text
  /// still on the pasteboard, and answers whether the field shows the text. The pasteboard is put back when it
  /// answers, so an app that reads the pasteboard a moment after the press still finds the text there. `answered`
  /// says, at the time it is asked, whether the app has answered the press: one that has not may take it later, and
  /// pastes what the pasteboard holds then.
  func pasteText(_ text: String, pid: Int32, restoration: (String) -> Void, before press: () throws -> Void,
                 landed: (_ answered: () -> Bool) -> Bool) throws -> String?
  /// Replaces a text field's whole value without a key window: selects all of it through AXSelectedTextRange, reads
  /// the selection back, then writes AXSelectedText. Follows vercel-labs/agent-desktop (Apache-2.0), cell_editor.rs.
  func replaceTextViaSelection(_ e: Element, _ s: String) -> AXOutcome
  /// Whether the element reports the whole of its text as selected, which is what Select All leaves in the field
  /// that has the keyboard; nil when it reports no selection. Never asked of a password field.
  func selectionCovers(_ e: Element) -> Bool?
  /// The window an element says it is in (through any sheet to its owner); nil when it cannot say, or sits in a menu
  /// or popover with a window of its own.
  func elementWindowID(_ e: Element) -> UInt32?
  /// The window numbers the element reports directly: a sheet's own and the window it is attached to, so a ref read on
  /// either is live on both. Empty when it cannot say.
  func elementWindowIDs(_ e: Element) -> Set<UInt32>
  /// A separate visible host for an offscreen sheet. Only needed if the normal window IDs disagree.
  func sheetHost(_ e: Element) -> UInt32?
  /// Whether `e` sits inside a child-window dialog currently attached inside `w`'s own live accessibility tree
  /// (such as Chromium's JS alert/confirm/prompt dialogs). Only called when normal window-ID checks disagree.
  func attachedDialogIn(_ e: Element, host w: WindowInfo) -> Bool
  /// The window a popover's own window hangs from; nil for any other window. Only asked when its app's keyboard is
  /// in another window.
  func popoverHost(_ w: WindowInfo) -> UInt32?
  /// The app's focused element, for telling whether a click by point moved the keyboard focus; nil when unknown.
  func focusedElement(pid: Int32) -> Element?
  /// The app's own windows on screen (ordinary ones, sheets, floating panels and dialogs), for telling whether an
  /// action opened or closed one. One window-server read.
  func appWindows(pid: Int32) -> Set<UInt32>
  /// The app's answer for its focused element, with a read that failed kept apart from an app that says it has
  /// none (FocusReading.read): typing into a named field is decided on it.
  func focusReading(pid: Int32) -> FocusReading<Element>
  /// What an element says is its own although it is not inside it: the option it names as its active one, and what
  /// it owns, such as the list that holds that option. A browser names the option as the app's focused element
  /// while the keyboard stays in the field (FieldFocus.judge). Empty when it names nothing of the kind.
  func ownedElements(_ e: Element) -> [Element]
  /// Whether an element is part of the selection of the table, outline, list, grid or browser it belongs to: it
  /// says so itself, or the container lists it among its selected rows, cells or children. A read that failed is
  /// kept apart from an answer (SelectionReading): keys for a row are decided on it (Runner.selectionHold).
  func selectionReading(of e: Element, in container: Element) -> SelectionReading
  /// Windows in front of `w` that can take its input, front to back: the same app's other on-screen windows, and Open
  /// and Save panels (which run in AppKit's XPC service) that overlap it.
  func blockers(_ w: WindowInfo) -> [Blocker]
  /// The first sheet, dialog or alert found open over `w` that `skip` does not pass over: one attached to it, or one
  /// its app draws inside it with no window of its own, as Safari does its prompts. Never a dialog of a web page's own
  /// making. Nil as well where none was found within a quarter of a second, however long the app takes to answer:
  /// `skip` counts toward that, and may be called on another thread.
  func openDialog(over w: WindowInfo, skip: @escaping (Element, NodeInfo) -> Bool) -> (element: Element, info: NodeInfo)?
  /// On-screen windows above the app layer (system chrome, its panels, pop-up menus), for telling whether an action
  /// on system chrome opened or closed one.
  func chromeWindows() -> Set<UInt32>
  /// The process that owns the keyboard focus (the system-wide focused element's), which for an Open or Save panel is
  /// AppKit's service rather than the app in front; nil when it cannot be read.
  func keyboardFocusPid() -> Int32?

  /// The Mac's own shortcuts as its list gives them, an entry for each, switched on or off; nil when the list could
  /// not be read (SystemShortcuts.reading). Asked once for an act, before its first key in front. It has no default,
  /// and neither have the three below: a platform that left one out would let keys and pointer events in front
  /// reach the Mac's shortcuts and the Apple menu unasked.
  func systemShortcuts() -> [SystemShortcuts.Entry]?
  /// The process whose menu bar is on screen: the app in front, or the one that had the bar before an app with no
  /// menu bar of its own came forward. Nil when it cannot be read.
  func menuBarOwner() -> Int32?
  /// The first item of the bar that app `pid` names as its menu bar, where macOS puts the Apple menu, whatever it is
  /// titled. Not an item of the bar its status items hang from. `item` is nil for an app that names no menu bar
  /// and for one that did not answer, and `answered` tells the two apart: an app too busy to say may have a menu
  /// bar all the same.
  func firstMenuBarItem(pid: Int32) -> (item: Element?, answered: Bool)
  /// The element of app `pid` under a global point, by one hit test and with nothing else read, and whether the
  /// app answered. `element` is nil where the app has nothing at the point and where it did not answer.
  func element(at global: CGPoint, pid: Int32) -> (element: Element?, answered: Bool)

  /// Asks the user whether `agent` may take the foreground, without taking focus from what they are doing, and waits up
  /// to `timeout` seconds on the caller's thread for their answer.
  func requestForegroundApproval(agent: Agent, reason: String?, timeout: TimeInterval) -> ForegroundDecision
  /// Tells the user the agent is done in the foreground and focus has returned. Returns at once.
  func notifyForegroundDone(agent: Agent, reason: String?)
}

/// Include disabled subtrees in the inventory so their shortcuts never fall through to events.
/// Keep the same modifier, Apple menu and blocked-command rules as the press path.
final class ShortcutInventory<S: AXSource>: AXSource {
  let source: S
  var disabled = Set<S.Element>()
  init(_ source: S) { self.source = source }
  /// The reads the source's app left unanswered are the search's to know of: a menu that was not read may list
  /// the combination.
  var unanswered: Int { source.unanswered }
  func info(_ e: S.Element) -> NodeInfo {
    var node = source.info(e)
    if !node.enabled { disabled.insert(e); node.enabled = true }
    return node
  }
  func children(_ e: S.Element) -> [S.Element] {
    let children = source.children(e)
    if disabled.contains(e) { disabled.formUnion(children) }
    return children
  }
  func match(root: S.Element, combo: Keys.Combo, now: () -> Date = Date.init) -> MenuEquivalent {
    switch MenuShortcuts.search(root: root, source: self, combo: combo, now: now) {
    case .found(let element, let path): return .item(path: path, disabled: disabled.contains(element))
    case .unlisted: return .unlisted
    case .unread(let why): return .unread(why)
    }
  }
}

/// Read-only macOS adapter. AXMenuBar is available even when a background app has no focused element.
private struct ShortcutSource: AXSource {
  struct Item: Hashable {
    let ax: AXUIElement
    static func == (a: Item, b: Item) -> Bool { CFEqual(a.ax, b.ax) }
    func hash(into h: inout Hasher) { h.combine(CFHash(ax)) }
  }
  private static let fields = [kAXRoleAttribute, kAXTitleAttribute, kAXEnabledAttribute, kAXMenuItemCmdCharAttribute,
                               kAXMenuItemCmdVirtualKeyAttribute, kAXMenuItemCmdModifiersAttribute] as CFArray
  /// Reads the app left unanswered: an item's attributes, or the items of a menu. Kept by reference, so every copy
  /// of this source counts into one place.
  final class Silence { var count = 0 }
  let silence = Silence()
  var unanswered: Int { silence.count }
  func info(_ e: Item) -> NodeInfo {
    var values: CFArray?
    let answer = AXUIElementCopyMultipleAttributeValues(e.ax, Self.fields, [], &values)
    guard answer == .success, let a = values as? [AnyObject], a.count == 6 else {
      if AXCode.unanswered(answer.rawValue) { silence.count += 1 }
      return NodeInfo(role: "AXUnknown")
    }
    let key = MenuShortcut(char: a[3] as? String, virtualKey: (a[4] as? NSNumber)?.intValue, modifiers: (a[5] as? NSNumber)?.intValue ?? 0)
    return NodeInfo(role: a[0] as? String ?? "", label: a[1] as? String ?? "", enabled: a[2] as? Bool ?? true, shortcut: key)
  }
  func children(_ e: Item) -> [Item] {
    var value: CFTypeRef?
    let answer = AXUIElementCopyAttributeValue(e.ax, kAXChildrenAttribute as CFString, &value)
    guard answer == .success else {
      if AXCode.unanswered(answer.rawValue) { silence.count += 1 }
      return []
    }
    return (value as? [AXUIElement] ?? []).map(Item.init)
  }
}

public extension Platform {
  func triggerMenuShortcut(pid: Int32, combo: Keys.Combo, matching path: String, before press: () throws -> Void) throws -> String? { nil }
  func documentHost(_ w: WindowInfo) -> String? { nil }
  func policyHit(_ w: WindowInfo, at point: CGPoint) -> (element: Element, labels: [String])? {
    guard let hit = pickCandidates(pid: w.pid, at: point).first(where: { $0.window == w.id }) else { return nil }
    return (hit.element, hit.info.secure ? [] : [AXTree.displayLabel(hit.info)])
  }
  func menuEquivalent(pid: Int32, combo: Keys.Combo) -> MenuEquivalent {
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, 2)
    var bar: CFTypeRef?
    let answer = AXUIElementCopyAttributeValue(app, kAXMenuBarAttribute as CFString, &bar)
    // An app that does not answer for its menu bar may well have one. Any other failure is its answer: it has none.
    if AXCode.unanswered(answer.rawValue) { return .unread(.silent) }
    guard answer == .success, let bar, CFGetTypeID(bar) == AXUIElementGetTypeID() else { return .unlisted }
    return ShortcutInventory(ShortcutSource()).match(root: .init(ax: bar as! AXUIElement), combo: combo)
  }

  func linkedElements(_ e: Element) -> [Element] { [] }
  func keepsSeveralChoices(_ e: Element) -> Bool? { nil }
  func glance(_ e: Element) -> (role: String, name: String, children: [Element])? {
    guard let i = info(e) else { return nil }
    return (i.role, i.label.isEmpty && i.role == "AXStaticText" ? i.value ?? "" : i.label, children(e))
  }
  func columnHeader(_ e: Element) -> ColumnHeaderState<Element>? { nil }
  func box(_ e: Element) -> (role: String, frame: CGRect?)? { info(e).map { ($0.role, $0.frame) } }
  func liveInfo(_ e: Element) -> ElementRead { info(e).map(ElementRead.ok) ?? .gone }
  func elementPid(_ e: Element) -> Int32? { nil }
  func isMenuBar(_ w: WindowInfo) -> Bool { StatusBar.isMenuBar(w, displays: []) }
  func appIdentity(pid: Int32) -> (app: String, bundle: String)? { nil }
  func frontmostWindow(pid: Int32) -> UInt32? { nil }
  func finishCursor(agent: Agent, interrupted: Bool) {}
  func ownsFocusedWindow(_ w: WindowInfo) -> Bool { focusedWindow(pid: w.pid) == w.id }
  func keyFocus(pid: Int32) -> KeyFocus { .unreadable }
  func pasteText(_ text: String, pid: Int32, restoration: (String) -> Void, before press: () throws -> Void) throws -> String? {
    try pasteText(text, pid: pid, before: press)
  }
  /// A platform that keeps no pasteboard staged for the look is asked once its paste is over, and has answered.
  func pasteText(_ text: String, pid: Int32, restoration: (String) -> Void, before press: () throws -> Void,
                 landed: (_ answered: () -> Bool) -> Bool) throws -> String? {
    let path = try pasteText(text, pid: pid, restoration: restoration, before: press)
    if path != nil { _ = landed { true } }
    return path
  }
  func isFocusedSecure(pid: Int32) -> Bool { false }
  func isInsideWebArea(_ e: Element) -> Bool { false }
  func openPanelIgnores(_ e: Element) -> Bool { false }
  func askForWebContent(in w: WindowInfo) -> Bool { false }
  func missingPage(in w: WindowInfo, settling: Bool) -> WebContent.Missing? { nil }
  func listsAttribute(_ e: Element, _ attribute: String) -> Bool { false }
  func webAreaAbove(_ e: Element) -> Bool? { isInsideWebArea(e) }
  func attributeListed(_ e: Element, _ attribute: String) -> Bool? { listsAttribute(e, attribute) }
  /// Whether a keyboard focus written to `e` through accessibility brings its app to the front (FocusFront). A
  /// browser on WebKit activates itself when an element of its page is given the focus that way. Every element of
  /// a Chromium page lists ChromeAXNodeId and takes the write where it is, and so does an app's own control. A
  /// read that failed on the way is neither answer.
  func focusFront(_ e: Element) -> FocusFront {
    FocusFront.judge(inPage: webAreaAbove(e)) { attributeListed(e, "ChromeAXNodeId") }
  }
  func setValue(_ e: Element, _ s: String, otherKind: Bool) -> AXOutcome {
    otherKind ? .unsupported("the element takes one kind of value") : setValue(e, s)
  }
  func replaceTextViaSelection(_ e: Element, _ s: String) -> AXOutcome { .unsupported("no selection write") }
  func selectionCovers(_ e: Element) -> Bool? { nil }
  func elementWindowID(_ e: Element) -> UInt32? { nil }
  func elementWindowIDs(_ e: Element) -> Set<UInt32> { elementWindowID(e).map { [$0] } ?? [] }
  func sheetHost(_ e: Element) -> UInt32? { nil }
  func popoverHost(_ w: WindowInfo) -> UInt32? { nil }
  func attachedDialogIn(_ e: Element, host w: WindowInfo) -> Bool { false }
  func focusedElement(pid: Int32) -> Element? { nil }
  func focusReading(pid: Int32) -> FocusReading<Element> { focusedElement(pid: pid).map(FocusReading.named) ?? .nothing }
  func ownedElements(_ e: Element) -> [Element] { [] }
  func selectionReading(of e: Element, in container: Element) -> SelectionReading { .unread }
  func selectedText(_ e: Element) -> String? { nil }
  func caretToEnd(_ e: Element) -> Bool { false }
  func caretAtEnd(_ e: Element) -> Bool { false }
  func selectWholeText(_ e: Element) -> Bool { false }
  func pointerWindow(at global: CGPoint) -> WindowInfo? { topWindow(at: global) }
  func blockers(_ w: WindowInfo) -> [Blocker] { [] }
  func openDialog(over w: WindowInfo, skip: @escaping (Element, NodeInfo) -> Bool) -> (element: Element, info: NodeInfo)? { nil }
  func chromeWindows() -> Set<UInt32> { [] }
  func appWindows(pid: Int32) -> Set<UInt32> { [] }
  func keyboardFocusPid() -> Int32? { focusedPid() }
  /// With nobody to ask (a test, a platform with no screen of its own), the request stands.
  func requestForegroundApproval(agent: Agent, reason: String?, timeout: TimeInterval) -> ForegroundDecision { .allowOnce }
  func notifyForegroundDone(agent: Agent, reason: String?) {}
}

/// What one act has sent so far. `left` turns true just before the first accessibility write or event, so a failure
/// can say whether the same call is safe to send again from what was delivered, never from its error code.
final class Delivery {
  var left = false
  /// Whether input went out to the app, which is what a reply says as `input_sent`: an event that was posted, a menu
  /// command that was pressed, or an accessibility action or a write of a value, of text or of a selection that the
  /// app did not refuse outright. `left` cannot say this. It turns true before the app is asked, so it is true after
  /// a write the app refused, and it turns true for what is only on the way to input: the window brought forward,
  /// the keyboard moved to the field that keys are meant for. Neither of those is input, and neither is the caret
  /// put at the end of a text, or the pointer moved to where a click will go. A focus counts where it is the act: a
  /// `focus` by ref, a click that accessibility answers by focusing, the focus a `choose` opens a list with.
  /// Raised by `went` alone. Whatever sends something new for an act calls it, or the reply says nothing was sent.
  private(set) var sent = false
  /// The act writes a whole value (`set_value`): sent again, it leaves what one such act leaves. Any other act that
  /// sent input would send it a second time. A refusal that comes after input of the act went reads this to say
  /// whether the same call can go again (bringForward).
  var rewrites = false
  /// What a refusal says of what the act sent, where it stopped before the next thing went. "Nothing was sent" is a
  /// promise, and it is kept only while no input of the act has gone: after that the refusal says that the rest was
  /// not sent, and `input_sent` beside it says the same.
  var nothingSent: String { sent ? "the rest of this act was not sent, and what it sent before that stays" : "nothing was sent" }
  /// An event was posted or a menu command was pressed: input went out.
  func went() { left = true; sent = true }
  /// An accessibility action or write, by what the app answered. An answer that proves it did not happen (the element
  /// does not take it, the attribute is read-only, the grant is gone) leaves `sent` as it was. Any other may have
  /// happened, an error after the call was made included.
  /// A write the app answered with ok and did not show is one of those: it is carried as a refusal, so that the
  /// next way follows it, and it went (AXOutcome.answeredNotShown).
  @discardableResult func went(_ r: AXOutcome) -> AXOutcome {
    if r.sentNothing { return r }
    if !r.isDenied { went() }
    return r
  }
  /// The look an act takes at its field once its paste was pressed, with the text still on the pasteboard. It
  /// answers whether the field shows the text, and the pasteboard is put back when it answers. `answered` says, at
  /// the time it is asked, whether the app has answered the press. Set by the act right before it pastes, and taken
  /// by that paste (Runner.paste).
  var pasteLook: ((_ answered: () -> Bool) -> Bool)?
  var restoration: String?
  /// The Mac's own shortcuts as they were read for this act: once, before its first key in front, so that every
  /// combination of the act is looked up in one reading (Runner.holdTheMacsShortcut).
  var shortcuts: SystemShortcuts.Reading?
  /// The act came to a place where it pastes its text, and the request kept the pasteboard out of it (`paste: false`).
  var pasteWithheld = false
  /// What the app named as its keyboard focus when keys of the caller's own went with no target, for the reply to
  /// name (`acted`) as the reply to a `type` with no target does.
  var keyboard: NodeInfo?
  var combosSent = 0
  /// The whole of a field's text was written to that field as its selection, for the keys of a `set_value` where the
  /// app has no Select All to press (Runner.selectOwnText). A refusal after it says so (`selection_written`). A
  /// Select All has its count, and a click for the keyboard its mark: without this one a refusal after the write
  /// would name nothing the act sent besides its value, while what the field holds may still be selected, so that
  /// the next key into it replaces it.
  var selectionWritten = false
  var typed = 0   // characters whose key went down
  /// What became of the front for an act that failed after its app came forward: whether it was handed back, and
  /// why not when the person's own input left it there. The refusal says it as a reply would (`act`).
  var front: (restored: Bool, note: String?)?
  /// One look at the app's keyboard focus while text goes into a text field named by ref: what the app names, by
  /// role and label, when that is another element than the field. Set once the keyboard is on the field.
  var look: (() -> String?)?
  /// What such a look named in place of the field, the first time one did. Part of the text may be there.
  var strayed: String?
  /// How what a field held was selected for the keyboard way of a value, while that way's input goes: set before
  /// it and taken back once the paste is pressed or the last key has gone. A refusal that ends it early names the
  /// selection (selectedFirst), since what was selected is still selected where nothing reached the field, and the
  /// next key there would replace it.
  var selectedForKeys: FieldSelection?
}

/// What an act does about a keyboard focus it is about to write (Runner.focusWrite).
enum FocusWrite {
  case write             // it is written
  case there             // the element has the keyboard already, as far as the app says: nothing is written, and the act goes on
  case held(FocusHeld)   // nothing is written, and the act stops
}

/// Why a keyboard focus was not written from the background (Runner.focusWrite).
enum FocusHeld: Equatable {
  /// The write would bring the app to the front, and the element does not have the keyboard. `inside`: the app
  /// names an element inside it, which is not the element having the keyboard.
  case takesFront(inside: Bool)
  /// Whether the write would bring the app to the front could not be read.
  case frontUnread
  /// The write would bring the app to the front, and the app did not answer which element has its keyboard.
  case focusUnread
}

/// What a keyboard focus was to be written for, where it was held back (Runner.focusHeld).
enum FocusFor {
  case keys                      // the keys or the text of an act
  case submission(value: Bool)   // a value, or a text, that is written to be submitted
  case focus                     // the focus itself: a `focus` by ref
  case click                     // a click by point that accessibility answers by focusing a field
}

public final class Runner<P: Platform> {
  public let platform: P
  public let leases: LeaseTable
  public let refs: RefTable<P.Element>
  public var now: () -> Date = Date.init
  /// A clock that only moves forward, in seconds: where an act's time went is measured on it (ActTiming, `timing`
  /// on the reply). Never `now`, the wall clock, which can be set while an act runs. Tests step it.
  public var clock: () -> TimeInterval = { ProcessInfo.processInfo.systemUptime }
  private let appLocks = NSLock()
  private var busy: [Int32: NSLock] = [:]   // one action per app: keyboard focus and menus belong to the app

  /// An app can take focus a second after a background press, past the initial settle check.
  /// Watch focus off the reply path at `lateFocusPoll` intervals to catch delayed activation.
  public var lateFocusWatch: TimeInterval = 2
  public var lateFocusPoll: TimeInterval = 0.1
  /// Runs a watch off the reply path. Tests run it inline or hold on to it.
  public var spawn: (@escaping () -> Void) -> Void = { DispatchQueue.global(qos: .userInitiated).async(execute: $0) }
  /// A late focus grab, already restored or not: pushed to core as the `took_focus` event.
  public var onLateFocus: (JSON) -> Void = { _ in }
  /// A line for the helper's log when a watch sees another app come forward.
  public var trace: (String) -> Void = { _ in }
  private enum FocusSource {
    // Nil PID only for a Menubar action with no identifiable owner.
    case action(WindowInfo, Int32?, Lease)
    // A background launch has no lease, PID or window yet.
    case launch(bundle: String, token: String, agent: Agent)
    // An act that reaches an app past this helper, as a page act over DevTools does: armed by the client before
    // the act and read by it before it replies. `pid` is the process that owns the act's window: another process
    // with the same bundle id, as the person's own browser beside a scratch one, is not the act's.
    case front(pid: Int32, bundle: String, token: String, agent: Agent)

    var agent: Agent {
      switch self {
      case .action(_, _, let lease): return lease.agent
      case .launch(_, _, let agent), .front(_, _, _, let agent): return agent
      }
    }
  }

  private struct FocusWatch {
    let id: Int
    let source: FocusSource
    /// The app that was in front at the latest look, when it was not a watched one: where a hand-back goes. It
    /// follows the front at every look, whether the person went there by input the helper saw, by a key it does
    /// not count, or the app came forward by itself. Their keys go to the app in front, so that is the one to put
    /// back, and never one that another has been in front of since.
    var front: Int32
    let start: Date
    /// How many more looks the watch has. A front watch gets `lateFocusWatch` worth of them once it has been read.
    var left: Int
    /// A front watch whose client has read it: what it finds from then on is told by the event alone.
    var read = false
    /// Until when a front watch hands back: its act is running, by its client's last word (`frontActFor`), or has
    /// just been read (`lateFocusWatch`). Nil for the other watches, which last no longer than that anyway.
    var actsUntil: Date?
    /// The connection that armed a front watch. Until it is read, the watch ends with it (`endWatches(client:)`).
    var client: String?
    /// The foreground hold that the watch's act borrowed the front under (`borrowFocus`), where the act could
    /// hand its front back under it as it ended: its caller's own. The watch goes on under it
    /// (`handsBackUnderItsHold`). Nil for every other watch.
    var hold: String?

    var token: String? {
      if case .front(_, _, let token, _) = source { return token }
      return nil
    }

    var unknownOwner: Bool {
      if case .action(_, nil, _) = source { return true }
      return false
    }

    func matches(_ pid: Int32, platform: P) -> Bool {
      switch source {
      case .action(_, let watchPid, _): return watchPid.map { $0 == pid } ?? (pid != front)
      case .launch(let bundle, _, _):
        return pid != front && platform.appIdentity(pid: pid)?.bundle.caseInsensitiveCompare(bundle) == .orderedSame
      case .front(let watchPid, _, _, _): return pid != front && pid == watchPid
      }
    }
  }
  /// The longest a front watch waits to be read: a page act that is still running after this is no longer watched.
  public var frontWatchLimit: TimeInterval = 120
  /// How long a front watch hands back after its client last said that the act is running: as it arms the watch,
  /// and again every few seconds until it reads it (`renewFront`). Twice what a client leaves between two such
  /// words and a little more, so that one of them may be lost or late. An app that comes forward after that is
  /// reported and left where it is: nothing ties it to the act any more, and the person may have brought it up.
  public var frontActFor: TimeInterval = 10
  /// How long a hand-back by a front watch is given to arrive before it is called not restored.
  public var handbackWait: TimeInterval = 1
  /// Why a front that an act took is left as it is. One list for every hand-back: a watch's (`checkWatch`), a
  /// foreground hold's that took one over (`claimOwedFront`) and an act's own (`restoreFocus` in `run`).
  enum FrontLeft: Equatable {
    /// A shortcut, a swipe or a click outside the app in front since the act began: the person may have switched.
    case switched
    /// A click in the app in front, or Return or Enter, shortly before: the person may have opened it. Read by
    /// a page act's watch alone, for a browser the person may be using too.
    case opened
    /// A click of the person's in the app that came forward, or in the act's window: they are there themselves.
    /// An act's own reply says it. A watch says nothing of a front that is the person's for certain.
    case clicked
    /// The app came forward after its act's time.
    case late
    /// Everything is stopped, the screen is locked or a foreground hold is running: nothing is brought forward.
    case held

    /// The reason as the reply gives it beside a false `focus_restored` (`focus_note`), in the helper's words.
    var note: String {
      switch self {
      case .switched: return "the user clicked elsewhere, pressed a shortcut or swiped since the act began, so the app in front was left there"
      case .opened: return "the user clicked or pressed Return or Enter just before the app came forward, so it was left in front"
      case .clicked: return "the user clicked in the app that came forward, so it was left in front"
      case .late: return "the app came forward after its act's time, so it was left in front"
      case .held: return "screen control is stopped, the screen is locked or a foreground hold is running, so no app was brought back"
      }
    }
  }
  /// What the person's own input says about `brought` being in front where `back` was.
  enum PersonsInput: Equatable { case none, pending, theirs, switched, opened }
  /// What a front watch found before it was read: whether the front was handed back, why not when it was left, and
  /// for a front left to the person's input (`opened`) where it would go back to, should the act say at its read
  /// that it brought the app forward itself, and when the look was that left it (`at`): the read hands back only
  /// what a look just before it left.
  private struct FrontOutcome { var restored: Bool; var left: FrontLeft?; var owed: (back: Int32, brought: Int32, at: Date)? }
  private var frontOutcomes: [String: FrontOutcome] = [:]
  /// The front an act of an agent took and could not hand back, for the foreground hold that follows it at once.
  private var unrestored: [String: (back: Int32, brought: Int32, at: Date)] = [:]
  /// How long after such an act a foreground hold of the same agent still takes the hand-back over.
  public var unrestoredFor: TimeInterval = 5
  /// A hand-back that an act of an agent still owed when a foreground hold of that agent began: to `back`, should
  /// an app that `matches` be in front by `until` with nothing the person did since `since` to explain it. The hold
  /// ends every watch, so it takes over what they owed (`setForegroundLease`). `back` is the app that was in front
  /// at the watch's latest look.
  /// `front`: a front watch's. The person's input counts for it as it does for the watch (`checkWatch`): for the
  /// two seconds before the look, and with their click or key just before as a reason to leave the front.
  private struct Owed { let back: Int32; let since: Date; let until: Date; let window: UInt32?; var front = false; let matches: (Int32) -> Bool }
  private let watchLock = NSLock()
  private var watches: [Int: FocusWatch] = [:]   // one per recent action; actions on other windows run concurrently
  private var watchSeq = 0
  private var foregroundActs = 0                 // while one runs, the target is in front on purpose

  // MARK: foreground handoff

  /// False never asks the user before granting the foreground: CLARA_SCREEN_NO_PROMPT=1, for unattended runs and VM
  /// evals, where nobody is there to answer.
  public var promptsForForeground = ProcessInfo.processInfo.environment["CLARA_SCREEN_NO_PROMPT"] != "1"
  /// How long the prompt waits for the user before the request fails as user_active.
  public var foregroundPromptTimeout: TimeInterval = 60
  /// After the user allows the foreground, their input for this long (the click itself, the pointer moving off the
  /// prompt) does not pause the lease.
  public var foregroundApprovalGrace: TimeInterval = 2
  /// How a foreground lease was granted, for the lease_set reply.
  public enum ForegroundGrant: String {
    case renewed, noPrompt = "no_prompt", idle, timedGrant = "timed_grant", allowOnce = "allow_once", allowTimed = "allow_timed"
  }
  /// One held foreground lease: whether the user approved it at the prompt, and what it brought forward over which app.
  private struct ForegroundHold {
    let agent: Agent; var reason: String?; var approved: Bool; var took = false; var back: Int32?; var brought: Int32?; var tookAt: Date?; var keyBack: KeyBack?
    /// What the acts of this agent just before the hold still owed. Looked at until the hold has taken the front.
    var owed: [Owed] = []
    /// The hold found `brought` in front by the doing of such an act and took the hand-back over. Until an act in
    /// front under the hold has said so.
    var inherited = false
    /// This hold with the front that an earlier one of its agent left to the agent's acts as it ended (leftFronts).
    /// As within one hold, the first app that was come over is where the user was, and the first key window that
    /// was raised over is the one to give back.
    func after(_ earlier: ForegroundHold) -> ForegroundHold {
      var h = self
      if earlier.took {
        if !h.took { h.brought = earlier.brought }
        h.took = true; h.back = earlier.back; h.tookAt = earlier.tookAt
      }
      h.keyBack = earlier.keyBack ?? h.keyBack
      return h
    }
  }
  /// A window raised over the key window of its own app, in the app where the user was: `over` is that key window,
  /// `raised` the window the agent raised last, `at` when the first one came up.
  private struct KeyBack { let pid: Int32; var raised: UInt32; let over: UInt32; let at: Date }
  private let foregroundLock = StopLock()        // the stop key and a Stop on an agent take it
  private let promptLock = NSLock()              // one prompt on screen at a time
  private var foregroundGrants: [String: Date] = [:]      // agent id -> when its "Allow 60s" runs out
  private var foregroundHolds: [String: ForegroundHold] = [:]   // by lease id
  /// The front that a hold left to the acts of its agent as it ended, by agent id: one of them was bringing a
  /// window forward just then, and the hold could not answer for what was still on its way (foregroundHandback).
  private var leftFronts: [String: ForegroundHold] = [:]
  private var raising: [String: Int] = [:]   // agent id -> how many of its acts are bringing a window forward now
  public init(platform: P, leases: LeaseTable, refs: RefTable<P.Element>) {
    self.platform = platform; self.leases = leases; self.refs = refs
  }

  private func lock(for pid: Int32) -> NSLock {
    appLocks.withLock { if let l = busy[pid] { return l }; let l = NSLock(); busy[pid] = l; return l }
  }

  /// Serialize with acts in this app. Each write requires the same window lease and owner.
  public func windowFrame(_ r: Request, displays: DisplayMap, cocoaVisibleFrames: [UInt32: CGRect] = [:],
                          write: (WindowInfo, FrameWrite) throws -> Void) throws -> JSON {
    let id = try r.require(r.windowID("window"), "window")
    guard let initial = platform.window(id) else { throw ScreenError(.noWindow, "window \(id) is gone") }
    let l = lock(for: initial.pid); l.lock(); defer { l.unlock() }
    func current() throws -> WindowInfo {
      guard !platform.isLocked() else { throw ScreenError(.locked, "the screen is locked or asleep") }
      guard let w = platform.window(id), w.pid == initial.pid, w.bundle == initial.bundle, !w.systemChrome,
            r.raw["pid"] == nil || r.int("pid") == Int(w.pid),
            r.raw["bundle"] == nil || r.string("bundle") == w.bundle else {
        throw ScreenError(.noWindow, "window \(id) is gone, changed owner or is system chrome")
      }
      if platform.isHidden(bundle: w.bundle) { throw ScreenError(.hiddenApp, "\(w.app) is hidden from agents") }
      if w.minimized { throw ScreenError(.minimized, "window \(id) is minimized") }
      return w
    }
    func checkLease() throws {
      let lease = try leases.check(lease: r.string("lease"), window: id, foreground: false, now: now())
      guard !lease.foreground else { throw ScreenError(.notLeased, "window_frame needs the window lease") }
    }
    try checkLease()
    let w = try current(), before = w.frame
    let target = try r.requestedFrame(from: before, displays: displays, cocoaVisibleFrames: cocoaVisibleFrames)
    refs.observe(id, size: before.size)
    let start = now(), front = platform.focusedPid()
    defer {
      if let front, front != w.pid, platform.focusedPid() == w.pid, !leases.userClickedSince(start, window: id) {
        _ = platform.activate(pid: front)
      }
    }
    // Resize first so the old size cannot force the requested origin off the destination display.
    if target.size != before.size {
      try checkLease()
      try write(w, .size(target.size))
    }
    if target.origin != before.origin {
      let live = try current()
      try checkLease()
      try write(live, .position(target.origin))
    }
    // AX success alone says nothing about an app's minimum size, snapping or a swallowed write.
    var after = try current().frame
    for _ in 0..<10 where after != target {
      platform.pause(0.04)
      after = try current().frame
    }
    let moved = before.origin != after.origin, resized = before.size != after.size
    return ["window": Int(id), "before": rectJSON(before), "after": rectJSON(after),
            "moved": moved, "resized": resized, "matched": after == target, "requested": rectJSON(target),
            "effect": (moved || resized ? Effect.changed : .noEffect).rawValue,
            "generation": refs.observe(id, size: after.size).generation]
  }

  /// Runs one action. A failure carries `retryable` and progress counts for partial text or key sequences. A refusal
  /// that knows the same call would be refused again says `retryable: false` itself, with a `reason` that tells a
  /// caller nothing was sent. One that does not say gets `retryable` here, from delivery: true when nothing left the
  /// helper. A failure that is not retryable and names no reason is read as input that may have arrived.
  ///
  /// Every reply, and every failure, also says `input_sent`: whether input went out to the app (Delivery.sent).
  /// `retryable` stays what it was, set from `left`, so a refusal can be not retryable and say that nothing was sent:
  /// the keyboard was moved to a field, or the window came forward, and then the act stopped.
  public func act(_ a: ActRequest) throws -> JSON {
    let d = Delivery()
    d.rewrites = a.op == .setValue
    do {
      var reply = try run(a, d)
      if let status = d.restoration { reply["restoration"] = status }
      // An act that was kept from pasting says so, and so does not read like one that had no need to.
      if d.pasteWithheld { reply["paste_withheld"] = true }
      // A hold that ended as this act raised its window left the front to it, and the act went on under a lease
      // that took the hold's place: it says what became of the front, as its refusal would have.
      if let front = d.front {
        reply["took_focus"] = true
        reply["focus_restored"] = front.restored
        if let note = front.note { reply["focus_note"] = note }
      }
      reply["input_sent"] = d.sent
      return reply
    } catch var e as ScreenError {
      if let status = d.restoration { e.extra["restoration"] = status }
      // Text that was typed because the pasteboard held its paste back, in a field that does not hold it: the
      // refusal says why it was typed (heldFromPasting).
      if Self.pasteHeldBack(d) { e = Self.heldFromPasting(e) }
      // Even a final confirm can lose focus after typing. A foreground retry would replay the prefix.
      if e.code == .needsForeground && (d.typed > 0 || d.combosSent > 0) {
        var extra = e.extra
        extra["reason"] = "focus_changed"
        e = ScreenError(.failed, "keyboard focus left window \(a.window) during input, so the remaining keys were not sent",
                        retryable: false, extra: extra)
      }
      // The keyboard way of a value ended before its input had gone: the refusal names what was selected for it.
      if let how = d.selectedForKeys { e = ScreenError(e.code, e.detail + Self.selectedFirst(how), retryable: e.retryable, extra: e.extra) }
      if d.combosSent > 0 { e.extra["combos_sent"] = d.combosSent }
      if e.retryable == nil { e.retryable = !d.left }
      if d.typed > 0, e.extra["typed_chars"] == nil { e.extra["typed_chars"] = d.typed }
      if d.selectionWritten { e.extra["selection_written"] = true }
      if d.pasteWithheld { e = Self.keptFromPasting(e) }
      // The app of an act that failed came forward: its refusal says so, as a reply does. Never as handed back
      // where the refusal itself says it is not: a menu the act put up and could not close holds the keyboard,
      // whichever app is in front.
      if let front = d.front {
        let restored = front.restored && (e.extra["focus_restored"] as? Bool ?? true)
        e.extra["took_focus"] = true
        e.extra["focus_restored"] = restored
        if let note = front.note { e.extra["focus_note"] = note }   // there is a reason only where the front was left
      }
      e.extra["input_sent"] = d.sent
      throw e
    }
  }

  /// The one way an act reaches the pasteboard: Edit > Paste pressed with the text staged there, and what was on it
  /// put back. An act whose request keeps the pasteboard out (`paste: false`, a caller whose policy does not allow
  /// the clipboard) stages nothing: this answers nil, as it does for an app with no Paste to press, so the keys
  /// carry the text, and the act is marked as kept from pasting. The press is held to what the act asks before it
  /// sends (beforeMenuPress): a refusal there is thrown on, with the pasteboard put back and nothing pasted.
  ///
  /// Once the item is pressed the act looks at its field (Delivery.pasteLook) with the text still on the
  /// pasteboard, and the pasteboard is put back after that look: an app that takes the pasteboard a moment after
  /// the press still finds the text there.
  private func paste(_ text: String, _ a: ActRequest, _ w: WindowInfo, start: Date, foreground: Bool, _ d: Delivery) throws -> String? {
    let look = d.pasteLook
    d.pasteLook = nil
    guard a.paste else { d.pasteWithheld = true; return nil }
    return try platform.pasteText(text, pid: w.pid, restoration: { d.restoration = $0 },
                                  before: { try self.beforeMenuPress(a, w, start, foreground) },
                                  landed: { answered in look?(answered) ?? false })
  }

  /// The failure of an act that was kept from pasting says so (`paste_withheld`), whatever went wrong. Where the
  /// keys changed the field and it does not hold the text, a paste would have carried it whole, so the sentence
  /// names that way too, and says what it is no help for: a field that rewrites what it is given answers a paste
  /// the same way. Keys that do not show get the mark and no more: a paste that does not show is refused for
  /// the same reason by the same two refusals (typedNowhere, keysUnseen), so the clipboard is no way on from there.
  /// The reason stays what it was: keys were sent, and what may be sent next follows from that.
  static func keptFromPasting(_ e: ScreenError) -> ScreenError {
    var extra = e.extra
    extra["paste_withheld"] = true
    let way = (extra["reason"] as? String) == "value_mismatch"
      ? "; the text was typed and not pasted, because this caller's policy does not allow the clipboard: with the clipboard class allowed it is pasted whole, which helps where keys were lost or altered on the way and not where the field rewrites what it is given" : ""
    return ScreenError(e.code, e.detail + way, retryable: e.retryable, extra: extra)
  }

  private func run(_ a: ActRequest, _ d: Delivery) throws -> JSON {
    let start = now()
    var timing = ActTiming(clock: clock)
    // Session shortcuts are refused before anything else, however the combination was built.
    if a.op == .keys { for k in a.keys { try Keys.refuseBlocked(k) } }
    if platform.isLocked() { throw ScreenError(.locked, "the screen is locked or asleep") }
    guard var w = platform.window(a.window) else { throw ScreenError(.noWindow, "window \(a.window) is gone") }
    if w.systemChrome, !a.systemChrome {
      throw ScreenError(.noWindow, "window \(a.window) is system chrome (\(w.app)), and system_chrome is false")
    }
    if w.minimized { throw ScreenError(.minimized, "window \(a.window) is minimized; restore it first") }
    if platform.isHidden(bundle: w.bundle) { throw ScreenError(.hiddenApp, "\(w.app) is hidden from agents") }
    if a.consent && !w.consentPrompt {
      throw ScreenError(.noWindow, "window \(a.window) is not a privacy prompt this helper knows (\(w.bundle)): the prompt closed and its number went to another window, or this helper's list of prompt apps is older than the caller's. Nothing was sent")
    }
    // set_value can fall back to typing, so it is held to the rule for keys.
    if w.consentPrompt && (a.op == .keys || a.op == .type || a.op == .setValue) {
      throw ScreenError(.badRequest, "Return picks the default button. Keystrokes reach the key window, which may be another window. Click the named button instead.",
                        retryable: false, extra: ["reason": "keys_on_consent"])
    }
    // A plain click on a prompt by auto stays a background act. The caller sends it again by hid when it did
    // nothing (the session's consentByPointer), so its picture is compared even where an AXPress said it worked.
    let consentClick = w.consentPrompt && a.method == .auto && a.plainClick
    let foreground = a.method == .foreground
    // An act that may bring its app forward for a key (`borrow_focus`) is input in front to the lease, as an act
    // by method foreground is: it needs the foreground lease, and the person's input anywhere holds it, before it
    // begins and at every check while it runs (checkCancelled). In every other way it stays a background act:
    // where its events go, and that the front it took is handed back by the act itself.
    let frontInput = foreground || a.borrowFocus || a.method == .hid
    let lease = try leases.check(lease: a.lease, window: a.window, foreground: frontInput, now: now())
    let gen = refs.observe(a.window, size: w.frame.size).generation
    if let g = a.generation, g != gen {
      throw ScreenError(.staleGeneration, "window \(a.window) is at generation \(gen), not \(g); look again")
    }
    // A combination that the Mac would take as a shortcut of its own is not posted in front (SystemShortcuts). Said
    // here for every key of the request, before the window comes forward and before any of them is sent.
    if a.op == .keys, foreground { try holdTheMacsShortcuts(a.keys, w, d) }

    // The wait for another action in this app is that action's time: it is in no stage of this one's timing.
    let l = lock(for: w.pid); timing.waiting(l.lock); defer { l.unlock() }
    // Waiting for another action in this app may have taken a while: nothing read before the wait still stands.
    w = try afterWait(a, w, start, foreground)
    // A Chromium or Electron app can have stopped giving its pages to accessibility since the read this act follows.
    // Its page is then out of the tree, where a ref is looked up, a point is hit-tested and the field that has the
    // keyboard is checked for a password. So the app is asked again first, and the page waited for within a bound.
    // That is a wait like the one for the lock, and the window is looked at again after it.
    let pageAwaited = platform.askForWebContent(in: w)
    if pageAwaited { w = try afterWait(a, w, start, foreground) }
    let (element, elementInfo, targetWindows, attachedDialogWindow) = try resolveTarget(a.target, window: w, generation: a.generation)
    // Text that names no element goes to whatever has the keyboard, and a password field stops it: that is told by
    // reading the element the app names as its keyboard focus. With the page out of the tree the field that has the
    // keyboard is out of it too. The look then finds the frame around the page, or nothing, and a look that cannot
    // see is not a look that saw no password field. So nothing is sent: no text and no key. A field of this window
    // that has the keyboard (a browser's address bar) is read as ever, and so is text sent to an element by its
    // ref. A field in another window of the app is no field of this one: an act in front brings this window forward
    // first, and its keys go to what has the keyboard in it then. For the same reason an act in front is asked
    // again once its window is in front (keyboardLeftTheField, below).
    let unseenPage = element == nil && Self.sendsTextToTheKeyboard(a) ? platform.missingPage(in: w, settling: pageAwaited) : nil
    if let unseenPage, !keyboardIsInAField(w) { throw Self.keyboardUnseen(w, unseenPage, a) }
    // A disabled control takes nothing: say so plainly rather than an uncertain failure. Scrolling over one still
    // scrolls what contains it. Follows vercel-labs/agent-desktop (Apache-2.0), core/actionability/gates.rs.
    if let info = elementInfo, !info.enabled, a.op != .scroll, case let .ref(r)? = a.target {
      // A password field goes unnamed here as in the reply: a refusal's words are kept by callers too.
      let name = info.secure || info.label.isEmpty ? "" : " \"\(AXTree.clean(info.label, 40))\""
      throw ScreenError(.failed, "\(r) (\(AXTree.shortRole(info.role))\(name)) is disabled; nothing was done",
                        retryable: false, extra: ["reason": "disabled"])
    }
    // Dangerous session menu items (Log Out, Lock Screen, Force Quit, Empty Trash) are refused by ref too, not only
    // by key or menu shortcut.
    if let info = elementInfo, info.role == "AXMenuItem", let combo = info.shortcut?.combo {
      try Keys.refuseBlocked(combo)
    }
    if let element, let info = elementInfo { try checkMenuBarItem(element, info, a, w, foreground: foreground) }
    // A press that opens a menu of the menu bar is written down before it goes out. The helper closes such a menu
    // itself when the person stops it or uses the Mac, when the lease ends and when the screen locks (OpenedMenus).
    // What is on that record is looked at again as this act ends. A press whose menus cannot be written down, since
    // the app does not say which of them are open, is refused here: nothing of it has gone out.
    let opening = try menuOpening(element, elementInfo, a, w, lease)
    defer { menusAfterAct(opening, agent: lease.agent.id, sent: d.left) }
    if a.confirm, !AXTree.confirmRoles.contains(elementInfo?.role ?? "") {
      throw ScreenError(.badRequest, "confirm needs a text field, combo box or stepper")
    }
    // choose acts on a control that holds options and on nothing else. Said here, before the cursor moves, before
    // the window comes forward and before anything is sent.
    if a.op == .action, a.action.flatMap(Semantic.parse) == .choose, let element, let info = elementInfo {
      try refuseUnlessItHoldsOptions(element, info, a.target)
    }
    var globalPoint: CGPoint?
    if a.op == .scroll, let element, let frame = elementInfo?.frame {
      globalPoint = try scrollPoint(element, frame: frame, window: w)
    } else {
      globalPoint = try point(a.target, element: elementInfo, window: w)
    }
    // A plain left click on a ref inside web content is a ladder of ways rather than one (ClickLadder). Its control
    // is what gets pressed, focused and read for the effect: the ref, or the pressable element just above it.
    let ladder = try w.consentPrompt ? nil : webClick(a, element, elementInfo)
    var ladderBefore: AXState?
    var ladderWatched = false   // the control says it is closed, so the ladder watches it after each way
    var ladderSeen: ClickLadder.Seen?
    var plan: Plan = try ladder == nil ? Methods.choose(a, actions: elementInfo?.actions ?? []) : .webClick
    // A ref accepted only because its child-window dialog is attached inside `w`'s AX tree (for example Chromium's
    // JS alert/confirm/prompt) can take accessibility actions directly, but pointer/keyboard events addressed to `w`
    // would not reach the dialog window. Refuse those before gliding, focusing, writing, or posting anything.
    if let dialogWindow = attachedDialogWindow {
      if a.method == .event || a.method == .foreground || a.method == .hid {
        throw attachedDialogPointerRefusal(dialogWindow: dialogWindow, host: w)
      }
      if a.confirm && elementInfo?.actions.contains("AXConfirm") != true {
        throw attachedDialogPointerRefusal(dialogWindow: dialogWindow, host: w)
      }
      switch plan {
      case .events, .foreground, .pickThenEvents, .focusThenEvents, .webClick:
        throw attachedDialogPointerRefusal(dialogWindow: dialogWindow, host: w)
      case .axPress, .axShowMenu, .axAction, .axSetValue, .axInsertText, .axFocus, .axCancelMenu:
        break
      }
    }
    // A pointer event at a ref lands on whatever is drawn where it goes. So a click, a press or a drag by ref that
    // is about to send one aims at a place where the ref shows, and sends none at a ref that is out of view
    // (pointerAim): a row its list has scrolled away lies inside the window's frame, with something else
    // drawn in its place. A point outside the window keeps its own refusal, and a scroll has its own aim
    // (scrollPoint). `unpressed` is what accessibility answered first, where it was asked.
    func aim(unpressed: String? = nil) throws -> CGPoint? {
      guard case .ref(let r)? = a.target, let element, let info = elementInfo, let frame = info.frame,
            [.click, .press, .drag].contains(a.op) else { return globalPoint }
      let to = pointerAim(element, info, frame: frame, in: w)
      if inWindow(to.point, w), to.away {
        throw Self.outOfViewRefusal(Self.refNamed(r, info), info, after: unpressed)
      }
      return to.point
    }
    // Where the plan is a pointer event already, that is settled here: before the cursor moves, before the window
    // comes forward and before anything is sent.
    if plan == .events || plan == .foreground { globalPoint = try aim() }
    // An event that is aimed only where accessibility leaves the click to one (a right click in a page, a press the
    // app refused, the last way of a click in a page) may go to another place than the cursor went to. What is over
    // that place is asked as it was for the first, and the cursor goes there. The picture is compared around it.
    func pointerMoves(to p: CGPoint?) throws {
      guard let p, p != globalPoint else { return }
      if let top = platform.topWindow(at: p), top.id != w.id, platform.isHidden(bundle: top.bundle) {
        throw ScreenError(.hiddenApp, "\(top.app) is over that point and hidden from agents")
      }
      globalPoint = p
      platform.glide(agent: lease.agent, window: w, to: p, label: describe(a, w, elementInfo))
    }

    if let p = globalPoint, let top = platform.topWindow(at: p), top.id != w.id, platform.isHidden(bundle: top.bundle) {
      throw ScreenError(.hiddenApp, "\(top.app) is over that point and hidden from agents")
    }

    try checkCancelled(start, a, foreground)
    timing.mark(.checks)
    platform.glide(agent: lease.agent, window: w, to: globalPoint, label: describe(a, w, elementInfo))
    timing.mark(.glide)
    defer {
      let interrupted = !leases.armed || leases.userInputSince(start, window: a.window, foreground: frontInput)
      platform.finishCursor(agent: lease.agent, interrupted: interrupted)
    }
    try checkCancelled(start, a, foreground)

    // Resolve before pressing. A menu item may disappear during AXPress.
    let menuBar = w.systemChrome && platform.isMenuBar(w)
    func owner(_ e: P.Element?) -> Int32? {
      guard w.systemChrome else { return w.pid }
      if let e, let pid = platform.elementPid(e), pid > 0, pid != w.pid { return pid }
      return menuBar ? nil : w.pid
    }
    var watchPid = owner(element)
    // Check for a previous steal before taking this action's baseline.
    settleWatches(replacing: watchPid, timing: &timing)
    if foreground {
      // An act in front ends every watch: its window is in front on purpose. What a watch that went on under the
      // hold still owed goes to the hold first.
      holdTakesOverItsWatches()
      watchLock.withLock { foregroundActs += 1; watches = [:] }
    }
    defer { if foreground { watchLock.withLock { foregroundActs -= 1 } } }
    let borrowingUnder = a.borrowFocus ? leases.foregroundLease?.id : nil
    let focusBefore = foreground ? nil : platform.focusedPid()
    // Whatever happens next, put the user's front app back if the action took it (Safari came forward on an AX focus).
    var focusReport: (took: Bool, restored: Bool) = (false, false)
    // Why a front this act took was left as it is, when the person's own input may explain it: a switch of
    // theirs (`switched`), or a click in the app that came forward (`clicked`).
    var focusLeft: FrontLeft?
    func restoreFocus() {
      guard let focusBefore, !focusReport.took || focusReport.restored,
            let after = platform.focusedPid(), after != focusBefore, watchPid == nil || after == watchPid else { return }
      // Where the person's own input may explain the app in front, it stays there, and the reply or the refusal
      // says so with the reason. An act whose app is in front where another was never says that it took nothing:
      // under a foreground hold no watch follows that could say it later, but for an act that borrowed the front
      // under its caller's own (handsBackUnderItsHold).
      //
      // Their click in the app they were in, or Return or Enter just before, does not count here (`byAct`). An
      // act of the helper's own brings its app forward by what it sends, a focus write into a WebKit page every
      // time, and a person who is writing presses Return every few seconds: read as theirs, it would leave the
      // agent's app in front in a large share of those acts, with their next keys going into it.
      func input() -> PersonsInput { personsInput(since: start, back: focusBefore, brought: after, window: a.window, byAct: true) }
      var doing = input()
      // A click of theirs whose place is not known yet is given the time of one look: in the app they were in it
      // explains nothing, and the front goes back. Still not placed after that, it is read as one that may have
      // switched apps, as a watch reads it at its last look.
      if doing == .pending { platform.pause(lateFocusPoll); doing = input() }
      switch doing {
      case .none, .opened: break   // `opened` is a page act's reason alone: not read here, and no reason to leave
      case .theirs: focusReport = (true, false); focusLeft = .clicked; return
      case .switched, .pending: focusReport = (true, false); focusLeft = .switched; return
      }
      // The front is not handed back over another agent's foreground lease, after a stop or under a locked
      // screen. The reply still says that it was taken.
      guard leases.canReturnFocus(for: lease, borrowingUnder: borrowingUnder, now: now()), !platform.isLocked() else { focusReport = (true, false); return }
      _ = platform.activate(pid: focusBefore)
      platform.pause(0.15)
      focusReport = (true, platform.focusedPid() == focusBefore)
    }
    var replied = false   // set as the reply is handed out: an act that leaves any other way has failed
    var sent = false   // input may have reached the app, so it may come forward later
    defer {
      if sent && (!menuBar || d.left) {
        if !replied {
          restoreFocus()
          // The refusal says it as a reply would. Not for an act in front: its front belongs to the foreground
          // lease, and the end of that lease reports the hand-back. A lease that ended while the act was raising
          // its window left the front to the act, which hands back and says so there (bringForward).
          if !foreground, focusReport.took { d.front = (focusReport.restored, focusLeft?.note) }
        }
        if let focusBefore, !focusReport.took || focusReport.restored {
          // An act that borrowed the front under its caller's own hold handed its front back under that hold
          // (restoreFocus). Its watch goes on under the hold by the same rule, asked here once: the hold is the
          // act's own agent's through the act's own connection (canReturnFocus).
          let own = borrowingUnder.flatMap { leases.canReturnFocus(for: lease, borrowingUnder: $0, now: now()) ? $0 : nil }
          watchFocus(.action(w, watchPid, lease), before: focusBefore, start: start, hold: own)
        } else if focusLeft == nil, let focusBefore, let brought = platform.focusedPid(), brought != focusBefore {
          // Taken and not handed back: a foreground hold of this agent that begins now takes the hand-back over.
          // Not what was left in front for the person's own input: that is theirs to keep.
          watchLock.withLock { unrestored[lease.agent.id] = (focusBefore, brought, now()) }
        }
      }
    }
    // A drag by point is judged too: a canvas that took the drag changes some pixels of the window.
    // Asked where it is used: around the place the event goes to, which an event that is aimed late moves.
    var probePoint: CGPoint? { (a.op == .click || a.op == .press || a.op == .drag) ? globalPoint.map { WindowSpace.toLocal($0, frame: w.frame) } : nil }
    let isPointTarget: Bool = { if case .point = a.target { return true }; return false }()
    let pointClick = isPointTarget && (a.op == .click || a.op == .press)
    // A right click or a control-click by point: the clicks that open a context menu. Only these pay for the menu
    // read (a walk of up to 120 accessibility nodes) and wait for a menu to animate in. A left click's pop-up menu is
    // a window above the app layer, which the chrome read before and after already catches.
    let contextClick = pointClick && (a.button == .right || a.mods.contains(.ctrl))
    // Only a click or a drag sent as pointer events has its picture compared before and after, by point or by ref:
    // nothing else says whether the view took it. An accessibility press is judged by what accessibility reads.
    var before: (thumb: [UInt8], region: [UInt8])?
    // Background events can make an AppKit app order the window front without activating it (seen on the first
    // event click into a freshly launched app). Nothing here can lower another app's window without reordering
    // the user's windows, so the reply reports the change.
    let coveredBefore = foreground ? [] : platform.overlapping(w, behind: false)
    // The same app's windows (and Open and Save panels) already in front of the target: a modal dialog among them takes
    // the input, which the reply names as blocked_by instead of a bare no_effect.
    let blockersBefore = a.op.isInput ? platform.blockers(w) : []
    let probeBefore = { if let lp = probePoint { before = self.platform.effectProbe(window: w, around: lp) } }

    var methodUsed = "ax"
    var extra: JSON = [:]
    var typeTarget: TypeTarget?
    var pastedType = false
    var menuItems: [String?] = []   // per key combination: the menu item it pressed, or nil when sent as events
    let pointerBefore = foreground || a.method == .hid ? platform.pointer() : nil
    func sendHID() throws {
      guard let p = globalPoint else { throw ScreenError(.badRequest, "method hid needs a point or a ref with a frame") }
      var click = a
      click.method = .hid
      defer { if let pointerBefore, !leases.userInputSince(start, window: a.window, foreground: true) { platform.warp(pointerBefore) } }
      try sendPointer(click, w, p, start: start, foreground: true, d)
      methodUsed = "hid"
    }

    // An accessibility action on a ref reads the element's state before and after, for its effect.
    var header: (element: P.Element, before: ColumnHeaderState<P.Element>)?
    func checkHeader(_ e: P.Element, _ info: NodeInfo) throws {
      if info.role == "AXButton" || info.role == "AXColumnHeader", let sort = platform.columnHeader(e) {
        header = (e, sort)
        try checkCancelled(start, a, foreground)
      }
    }
    var stateBefore: AXState?
    var pendingSheetPress: (button: P.Element, owner: UInt32, sheet: UInt32, result: AXOutcome)?
    var pendingOpen: (result: AXOutcome, panel: (owner: UInt32, sheet: UInt32)?)?
    var axEffect: Effect?
    var targeted = false   // the action was aimed at the state read, so no change means no effect
    var acted = elementInfo   // what the action was aimed at, named in the reply
    var actedOn = element     // the same as the element itself: where the keyboard ends up is set against it
    let semantic = plan == .axAction ? a.action.flatMap(Semantic.parse) : nil
    var verbAnswer: (() -> (effect: Effect, extra: JSON))?   // what a state verb did, to be asked once the settle time has passed
    var menuReleased: Bool?   // choose put up a menu, which held the desktop's keyboard: whether it is closed again
    if let element, [.axPress, .axAction, .axSetValue, .axInsertText, .axFocus].contains(plan) { stateBefore = platform.state(element) }
    // Escape with a menu open: AXCancel closes it in the background, where a key event needs the key window.
    var openMenu: P.Element?
    if !foreground, a.method == .auto, a.op == .keys, a.target == nil, a.keys.count == 1, a.keys[0].keyCode == Keys.escape, a.keys[0].mods.isEmpty {
      openMenu = platform.openMenu(window: w)
      if openMenu != nil {
        // Not while the app's Apple menu is open or has the keyboard: the person is in it then, and no key goes to
        // the app behind them, this one included, in whichever form (holdKeysForAppleMenu).
        try holdKeysForAppleMenu(w, foreground: false, combo: a.keys[0], d)
        plan = .axCancelMenu
      }
    }
    // Inside a web page AXShowMenu opens the browser's context menu (an HTML select opened it instead of its list),
    // so the right click goes as a window-targeted event there.
    if plan == .axShowMenu, let element, platform.isInsideWebArea(element) {
      plan = .events
      extra["fallback"] = "event"
      try pointerMoves(to: aim())
    }
    // A click by point lands on whatever is under it in this window: never a password field (including one in a sheet
    // or whose window could not be read). Only another window's password field is ignored. The reply names what a
    // click is aimed at whichever way it goes: for one sent to the point, the element under the point.
    if isPointTarget, a.op == .click || a.op == .press, plan == .events || plan == .foreground, let p = globalPoint {
      let under = platform.pickCandidates(pid: w.pid, at: p)
      if plan == .events { try refuseSecure(under.filter { $0.window == nil || $0.window == w.id }.map(\.info)) }
      acted = Self.underPoint(under, w)
      actedOn = Self.elementUnderPoint(under, w)
    }
    // A click by ref that goes to the middle of the ref as pointer events lands on whatever is under that point as
    // well. Inside web content these are the clicks the ladder does not take: a right, double or modified one. They
    // are looked at first, as the ladder's own pointer event is.
    if !isPointTarget, plan == .events { try lookFirst(a, w, element, elementInfo, at: globalPoint) }

    // A click on system chrome shows in other windows, not its own: the menu bar looks the same with Control Center open.
    // A click sent as pointer events in an app window can too: a context menu is a window of its own above the app
    // layer, and neither it nor a move of keyboard focus need change a pixel near the point. A click by ref that
    // goes as pointer events is judged as one by point is.
    let refPointer = !isPointTarget && (a.op == .click || a.op == .press) && (plan == .events || plan == .foreground)
    var pointerClick = pointClick || refPointer
    let context = contextClick || (refPointer && (a.button == .right || a.mods.contains(.ctrl)))
    var chromeBefore: Set<UInt32>? = w.systemChrome || pointerClick ? platform.chromeWindows() : nil
    let menuBefore: Bool? = context ? platform.openMenu(window: w) != nil : nil
    // An accessibility press says it was delivered, not what it did, so the app's focused element is read around it
    // too: focus that went to something else is a sign of what it did. A focus act is judged by where the keyboard
    // ended up. The read keeps its error (FocusReading): an app that did not answer has not said that nothing has
    // its keyboard.
    let pressedByRef = element != nil && semantic == nil && [.axPress, .axShowMenu, .axAction, .webClick].contains(plan)
    var focusedBefore: FocusReading<P.Element>? = pointerClick || pressedByRef || plan == .axFocus ? platform.focusReading(pid: w.pid) : nil
    // Another window of the app that opens or closes (a sheet, a dialog, a document a double click opened) shows a
    // click or a press did something where the picture near the point and the pressed element's state do not.
    let othersBefore: Set<UInt32>? = pointerClick || pressedByRef ? platform.appWindows(pid: w.pid).subtracting([w.id]) : nil
    // The sheet the element is in and the window that sheet is attached to, both on screen.
    func attachedSheet() -> (owner: UInt32, sheet: UInt32)? {
      guard targetWindows.count == 2, let othersBefore,
            let owner = platform.elementWindowID(element!), targetWindows.contains(owner) else { return nil }
      if targetWindows.contains(w.id), let other = targetWindows.first(where: { $0 != w.id }), othersBefore.contains(other) {
        return (owner, owner == w.id ? other : w.id)
      }
      // A SwiftUI alert's own window is never on screen: another one draws it, and that is the one seen to close. The
      // button is read and pressed by the number of the window it hangs from or of the one that draws it.
      guard let drawn = platform.sheetHost(element!), drawn != owner,
            owner == w.id && othersBefore.contains(drawn) || drawn == w.id && othersBefore.contains(owner) else { return nil }
      return (owner, drawn)
    }
    // A click that becomes a pointer event only after accessibility refused it is watched from then on, as any
    // pointer click is from the start.
    func watchPointer() {
      guard !pointerClick else { return }
      pointerClick = true
      chromeBefore = platform.chromeWindows()
      focusedBefore = platform.focusReading(pid: w.pid)
      probeBefore()
    }
    // What a point click's accessibility pick acted on, with its state before, and whether focus was what it set.
    var picked: (element: P.Element, info: NodeInfo, before: AXState?, focus: Bool)?

    // A queued action and the cursor glide can both outlast the original observation.
    if let expected = a.expectedFacts {
      let current = try describe(a, expectedPid: Int(w.pid), expectedBundle: w.bundle)
      guard Self.unchanged(current, since: expected) else {
        throw ScreenError(.staleRef, "target changed after classification")
      }
      try checkCancelled(start, a, foreground)
    }
    // An AXPress on a prompt may report success without closing it. Compare the picture for that press too.
    if consentClick && (plan == .axPress || plan == .pickThenEvents) { probeBefore() }
    timing.mark(.baselines)
    sent = true
    // A set_value that goes by the keyboard alone gets the keyboard onto its field itself (setValue).
    let keysOnly = plan == .axSetValue && elementInfo.map { ValueLadder.ways(method: a.method, role: $0.role, secure: $0.secure, inWeb: false).first == .keys } == true
    // A field with no confirm action is submitted by a Return, and under a sheet of its window that Return would go
    // to the sheet (windowOver). Seen before anything of the act went, nothing goes: no value and no text either,
    // since neither could be submitted.
    if a.confirm, let element, let info = elementInfo, !info.actions.contains("AXConfirm"), let over = windowOver(element, in: w) {
      throw Self.returnNotSent(.window(over), w, info, value: a.op == .setValue, sent: false, byKeys: false, foreground: foreground, first: true)
    }
    // Safari accepts AXValue and AXConfirm outside an editing session without navigating. Focus the field before
    // the write so its editor handles the confirmation. Typing by events already focuses the ref before typing.
    if a.confirm, !keysOnly, plan == .axSetValue || plan == .axInsertText, let element {
      if !foreground, elementInfo?.actions.contains("AXConfirm") != true { try checkKeyWindow(w) }
      // In a page of a WebKit browser that is not in front this write would bring the browser forward
      // (focusWrite). A field the app already names is in its editing session, so nothing is written for it. For
      // any other the act stops here, before the value: nothing has been sent, and the caller decides whether the
      // window comes forward for it.
      var focusWritten = false
      switch focusWrite(to: element, elementInfo, in: w, foreground: foreground) {
      case .there: break
      case .held(let why): throw Self.focusHeld(why, w, elementInfo, for: .submission(value: a.op == .setValue))
      case .write:
        d.left = true
        guard platform.setFocused(element) else { throw ScreenError(.failed, "the field refused focus for submission") }
        focusWritten = true
      }
      // A page can turn a field into a password field as it takes the keyboard, and this write is where it takes
      // it: the field says it has the focus afterwards, so nothing below presses it or looks again. A field that
      // was read as no password field gets nothing on the strength of that read, and one that does not answer now
      // is not known to be none. A field that had the keyboard already, so that nothing was written for it, is
      // looked at the same way: a field that cannot be read gets no text, however it came by the keyboard, and
      // nothing below looks again. Of that one the refusal says what is known, that it turned after it was read.
      if elementInfo?.secure == false {
        guard let focusedField = platform.state(element) else { throw Self.fieldUnread(.focusedForSubmit(typed: plan == .axInsertText)) }
        if focusedField.secure { throw Self.becamePasswordBeforeSubmit(typed: plan == .axInsertText, focusWritten: focusWritten) }
      }
    } else if plan == .axSetValue, !keysOnly, let element, let info = elementInfo,
              stateBefore?.focused != true, stateBefore?.value != a.text,
              isSearchField(info, window: w) {
      // SwiftUI .searchable accepts AXValue outside an editing session but only updates its binding
      // through the field editor, whether placed in a toolbar, sidebar, or sheet. Focus a native
      // search field once before the write, without submitting the search.
      // A search field inside web content has no such editor and takes the value the way any web
      // field does, below. If the walk to check for web content failed from the background, refuse
      // without writing rather than guessing on a WebKit page.
      switch platform.webAreaAbove(element) {
      case true: break
      case nil:
        if !foreground { throw Self.focusHeld(.frontUnread, w, info, for: .focus) }
      case false:
        if !foreground { try checkKeyWindow(w) }
        try checkCancelled(start, a, foreground)
        d.left = true
        // Only the focus write went. A field that has the keyboard already skips this step, so a click in it is the way on.
        guard platform.setFocused(element), platform.state(element)?.focused == true else {
          throw ScreenError(.failed, "the search field did not enter editing mode; nothing was written. Click in it first, then send the value again",
                            retryable: false, extra: ["reason": "focus_refused"])
        }
      }
    }
    switch plan {
    case .axAction where semantic == .choose:
      // A dropdown brought to an option by its text: its own ladder, in ChooseOption.swift. With method foreground
      // the window comes forward first, as for any foreground act, and the pointer goes back where it was.
      if foreground {
        methodUsed = "foreground"
        focusReport.took = try bringForward(w, keyboard: true, d, agent: lease.agent.id, since: start)
      }
      defer { if let pointerBefore, !leases.userInputSince(start, window: a.window, foreground: true) { platform.warp(pointerBefore) } }
      let r = try runChoose(a, element!, elementInfo!, window: w, start: start, foreground: foreground, attachedDialog: attachedDialogWindow, d)
      axEffect = r.effect; menuReleased = r.menuReleased
      if r.sentEvents, !foreground { methodUsed = "event" }
      for (k, v) in r.extra { extra[k] = v }
    case .axAction where semantic != nil:
      let answer = try runSemantic(semantic!, element!, elementInfo!, before: stateBefore, window: w, a, start: start, foreground: foreground, d)
      verbAnswer = answer
      if semantic == .select, let element, let elementInfo, panelStillIgnores(element) {
        guard foreground else { throw Self.panelUnfocused(w, elementInfo) }
        try holdTheWrite(start, a, foreground, behind: "\(Self.called(elementInfo)) was selected before that, and the Open panel had not taken it")
        methodUsed = "foreground"
        focusReport.took = try bringForward(w, keyboard: false, d, agent: lease.agent.id, since: start)
        // Once its list has the keyboard, the panel takes the row that is selected in it. One that then leaves its
        // button disabled does not accept the row: a folder, or a type of file that was not asked for.
        if !panelStillIgnores(element) {
          verbAnswer = {
            var r = answer()
            if r.extra.removeValue(forKey: "already") != nil { r.effect = .changed }
            return r
          }
        }
      }
    case .axPress, .axShowMenu, .axAction:
      let raw: String
      if plan == .axPress { raw = "AXPress" } else if plan == .axShowMenu { raw = "AXShowMenu" }
      else {
        guard let name = a.action, let r = AXTree.resolveAction(name, in: elementInfo?.actions ?? []) else {
          throw ScreenError(.badRequest, "no action \"\(a.action ?? "")\"; it has: \((elementInfo?.actions ?? []).map(AXTree.shortAction).joined(separator: ", ")), or one of \(Semantic.allCases.map(\.rawValue).joined(separator: ", "))")
        }
        raw = r
      }
      if raw == "AXPress", let element, let elementInfo { try checkHeader(element, elementInfo) }
      if plan == .axPress {
        // A sheet button may be read by either window number. Identify both before the press can remove it.
        var pair: (owner: UInt32, sheet: UInt32)?
        if elementInfo?.role == "AXButton", let attached = attachedSheet() {
          pair = attached
          try checkCancelled(start, a, foreground)
        }
        d.left = true
        let r = d.went(platform.perform(element!, action: raw, timeout: 2))
        // Web content can refuse AXPress outright: then, and only then, the element's middle gets a window-targeted
        // click, after checking that no password field or covering control sits under that point. An uncertain or
        // delivered press is never sent again.
        // The pointer event that stands in for it is aimed as any is, and none goes to an element out of view.
        if case .unsupported = r, a.method == .auto {
          if let dialogWindow = attachedDialogWindow {
            throw attachedDialogPointerRefusal(dialogWindow: dialogWindow, host: w)
          }
          try pointerMoves(to: aim(unpressed: "\(AXTree.shortAction(raw)) is not supported here"))
        }
        if case .unsupported = r, a.method == .auto, elementInfo?.frame != nil, let p = globalPoint, inWindow(p, w) {
          let under = platform.pickCandidates(pid: w.pid, at: p).filter { $0.window == nil || $0.window == w.id }
          try refuseSecure(under.map(\.info))
          if under.isEmpty || under.contains(where: { $0.element == element! }) {
            if Self.gatedByFirstMouse(a, foreground: false), droppedByWebKitFirstMouse(element, in: w) {
              throw Self.firstMouseRefusal(w, acted)
            }
            var c = a; c.op = .click; c.button = .left; c.mods = []
            watchPointer()
            try sendPointer(c, w, p, start: start, foreground: false, d)
            methodUsed = "event"; extra["fallback"] = "event"
          } else {
            try check(r, raw)
          }
        } else if let pair, r == AXCode.grade(AXCode.attributeUnsupported, write: false) {
          pendingSheetPress = (element!, pair.owner, pair.sheet, r)
        } else {
          try check(r, raw)
        }
      } else if raw == "AXOpen", stateBefore != nil {
        let panel = attachedSheet()
        d.left = true
        let r = d.went(platform.perform(element!, action: raw, timeout: 2))
        if r == AXCode.grade(AXCode.attributeUnsupported, write: false) { pendingOpen = (r, panel) } else { try check(r, raw) }
      } else {
        try perform(element!, raw, d)
      }
      targeted = plan == .axPress && Self.toggles(elementInfo!)
    case .axSetValue:
      // The value goes by the ways its field takes and the method allows, and the field is read back after each
      // (ValueLadder, setValue). With method foreground the keys go with the window in front, and the pointer goes
      // back where it was after a click for focus.
      defer { if extra["focus_click"] != nil, let pointerBefore, !leases.userInputSince(start, window: a.window, foreground: true) { platform.warp(pointerBefore) } }
      let wrote: (method: String, effect: Effect?)
      do {
        wrote = try setValue(a, w, element!, elementInfo, before: stateBefore, at: globalPoint, start: start, attachedDialog: attachedDialogWindow, d, &extra) {
          focusReport.took = try self.bringForward(w, keyboard: true, d, agent: lease.agent.id, since: start)
          if !w.systemChrome, let p = globalPoint, let top = self.platform.topWindow(at: p), top.pid != w.pid {
            throw ScreenError(.failed, "\(top.app) is still in front of the target after raising it", retryable: true)
          }
        }
      } catch var refused as ScreenError {
        // A refusal still says what was pressed or clicked to bring the focus to the field.
        for key in ["focus_press", "focus_click"] where extra[key] != nil { refused.extra[key] = true }
        if refused.extra["focus_click"] != nil { refused.retryable = false }
        throw refused
      }
      methodUsed = wrote.method
      axEffect = wrote.effect
      // A write is aimed at the value it leaves, so a value that reads as before shows that nothing happened. Keys
      // that left the field's value out of the answer (a Tab or a Return in the text moves on from the field) are
      // not: a field that sends its text and empties on Return reads as it did before, and so does a text area that
      // never shows what it holds. There the effect is unknown unless the element is seen to have changed.
      targeted = !(wrote.effect == nil && d.typed > 0)
    case .axInsertText:
      // In a web page what is written can go to the field with the page's focus and not to this one: looked at
      // before anything is written, and nothing is on a look that failed.
      if let info = elementInfo { try holdTextFromAnotherField(element!, info, in: w) }
      // Only a certain refusal falls back to replacing the value; an uncertain insert may have landed already.
      // A secure field's value is never read, so it is never rebuilt from it.
      d.left = true
      switch d.went(platform.insertText(element!, a.text ?? "")) {
      case .unsupported where !(elementInfo?.secure ?? true):
        try write(d.went(platform.setValue(element!, (platform.value(element!) ?? "") + (a.text ?? ""))), "the text")
      case let r: try write(r, "the text")
      }
      targeted = true
    case .axFocus:
      // In a page of a WebKit browser that is not in front the write would bring the browser forward (focusWrite).
      // An element the app already names has the keyboard: nothing is written, and the reply says that there was
      // nothing to do. For any other nothing is sent, and the refusal names the ways that work.
      switch focusWrite(to: element!, elementInfo, in: w, foreground: foreground) {
      case .there:
        axEffect = .noEffect
        extra["already"] = true
      case .held(let why): throw Self.focusHeld(why, w, elementInfo, for: .focus)
      case .write:
        d.left = true
        // The focus write is the one way a focus by ref has, so the same call would be refused again.
        guard platform.setFocused(element!) else {
          throw ScreenError(.failed, "the element refused focus; nothing was pressed or typed. Click it instead", retryable: false, extra: ["reason": "focus_refused"])
        }
        d.went()   // the focus is the act
      }
      targeted = true
    case .axCancelMenu:
      watchPid = owner(openMenu)
      d.left = true
      let r = d.went(platform.perform(openMenu!, action: "AXCancel", timeout: 2))
      if case .unsupported = r {
        // The menu certainly did not take the cancel: the key goes as an event, as it would have.
        plan = .events
        methodUsed = "event"
        menuItems = try sendEvents(a, w, element: nil, globalPoint: globalPoint, start: start, foreground: false, d)
      } else {
        try check(r, "AXCancel")
        methodUsed = "ax_cancel"
        platform.pause(0.05)
        if platform.openMenu(window: w) != nil,
           let item = platform.children(openMenu!).first(where: { platform.info($0)?.actions.contains("AXCancel") == true }) {
          // AppKit context menus return success on AXMenu's AXCancel without dismissing; cancelling an item closes it.
          d.went(platform.perform(item, action: "AXCancel", timeout: 2))
          for _ in 0..<4 { platform.pause(0.05); if platform.openMenu(window: w) == nil { break } }
        }
        axEffect = platform.openMenu(window: w) == nil ? .changed : .unknown
      }
    case .webClick:
      let c = ladder!
      if c.above {
        acted = c.info
        actedOn = c.control
        extra["picked"] = Self.named(c.info)
      }
      if c.rungs.first == .press { try checkHeader(c.control, c.info) }
      ladderBefore = platform.state(c.control)
      // Only a control that lists AXExpanded and reads closed says afterwards whether the click opened it, and only
      // where opening is what a click is for.
      ladderWatched = ClickLadder.opens(role: c.info.role, expanded: ladderBefore?.expanded, takesCaret: c.caret,
                                        listsExpanded: platform.listsAttribute(c.control, "AXExpanded"))
      let answer = try climb(c, a, w, ref: element!, at: globalPoint, watched: ladderWatched, start: start, d,
                             inFront: focusBefore == w.pid, front: { restoreFocus(); return focusReport }, beforePointer: watchPointer,
                             moved: pointerMoves)
      methodUsed = answer.rung.rawValue
      if !answer.outcome.earlier.isEmpty { extra["tried"] = answer.outcome.earlier.map(\.json) }
      if answer.outcome.pointerIsFallback { extra["fallback"] = "event" }
      ladderSeen = answer.seen
      // A window above the app layer that the ladder's watch saw come or go is reported like one after any pointer
      // click: compared once more when the act has settled.
      if chromeBefore == nil { chromeBefore = answer.above }
      targeted = Self.toggles(c.info)
    case .pickThenEvents:
      let p = globalPoint!
      // A point is not a way into the Apple menu, whichever way the click would go: as a press of the element under
      // it here, or as a pointer event further down (holdPointerForAppleMenu).
      try holdPointerForAppleMenu(at: p, w, foreground: foreground, sent: d.sent)
      let allCands = platform.pickCandidates(pid: w.pid, at: p)
      // Refuse a password field in this window, in its sheets, or whose window could not be read.
      try refuseSecure(allCands.filter { $0.window == nil || $0.window == w.id }.map(\.info))
      // Only elements this window (or its sheets) owns are pressed by AX pick. System chrome's elements (a Dock item,
      // a status item) sit in no accessibility window, so there the ones under the point are the chrome's own.
      let cands = allCands.filter { $0.window == w.id || (w.systemChrome && $0.window == nil) }
      var handled = false
      var webMenu = false
      if let (i, how) = AXTree.pick(cands.map { ($0.info, $0.selectable, $0.focusable) }, right: a.button == .right, showMenu: a.method == .ax,
                                    canvas: { i in
                                      AXTree.isCanvas(role: cands[i].info.role, inPage: self.platform.isInsideWebArea(cands[i].element),
                                                      listsURL: self.platform.listsAttribute(cands[i].element, "AXURL"))
                                    },
                                    combined: { i in
                                      AXTree.isCombined(cands[i].info, inPage: self.platform.isInsideWebArea(cands[i].element),
                                                        inToolbar: self.isInToolbar(cands[i].element))
                                    }) {
        let e = cands[i].element
        if a.expectedFacts != nil, platform.policyHit(w, at: p)?.element != e {
          throw ScreenError(.staleRef, "the point resolved to a different control")
        }
        watchPid = owner(e)
        handled = true
        picked = (e, cands[i].info, platform.state(e), how == .focus)
        switch how {
        case .press:
          // A press the element certainly did not take goes as events instead; an uncertain one is never sent again.
          try checkHeader(e, cands[i].info)
          d.left = true
          let r = d.went(platform.perform(e, action: "AXPress", timeout: 2))
          if case .unsupported = r, a.method != .ax { handled = false } else { try check(r, "AXPress") }
        case .showMenu:
          if platform.isInsideWebArea(e) { handled = false; webMenu = true }
          else { try perform(e, "AXShowMenu", d) }
        // The write answers yes or no, and a no does not say that nothing happened: it counts as sent either way.
        case .select: d.went(); guard platform.setSelected(e) else { throw ScreenError(.failed, "row refused selection") }
        case .focus:
          // In a page of a WebKit browser that is not in front the write would bring the browser forward
          // (focusWrite), so there accessibility has no way to answer this click. A field the app already names
          // has the keyboard: nothing is written and nothing is clicked. For any other, method ax refuses here
          // with nothing sent; method auto falls through to the pointer path below, which refuses a confirmed
          // inactive WebKit page as first_mouse and still lets an unread read fall back to a background event.
          switch focusWrite(to: e, cands[i].info, in: w, foreground: false) {
          case .there: break
          case .held(let why):
            if a.method == .ax { throw Self.focusHeld(why, w, cands[i].info, for: .click) }
            handled = false
          case .write:
            d.left = true
            guard platform.setFocused(e) else {
              throw ScreenError(.failed, "field refused focus; nothing was clicked. Click it with method event instead", retryable: false, extra: ["reason": "focus_refused"])
            }
            d.went()   // the focus is what this click did
          }
        }
        if handled {
          acted = cands[i].info
          actedOn = cands[i].element
          extra["picked"] = AXTree.shortRole(cands[i].info.role) + (cands[i].info.label.isEmpty ? "" : " \"\(AXTree.clean(cands[i].info.label, 40))\"")
        }
      }
      if webMenu { extra["fallback"] = "event" }
      if !handled {
        if a.method == .ax, !webMenu {
          throw ScreenError(.failed, "nothing actionable under that point; nothing was done. Use method auto or event, or a ref",
                            retryable: false, extra: ["reason": "unsupported_action"])
        }
        plan = .events
        methodUsed = "event"
        // Nothing was pressed, so the click goes to the point, and the reply names what is under it.
        acted = Self.underPoint(allCands, w)
        actedOn = Self.elementUnderPoint(allCands, w)
        if Self.gatedByFirstMouse(a, foreground: false), droppedByWebKitFirstMouse(actedOn, in: w) {
          throw Self.firstMouseRefusal(w, acted)
        }
        if before == nil { probeBefore() }
        try sendPointer(a, w, p, start: start, foreground: false, d)
      }
    case .events where a.method == .hid:
      probeBefore()
      try sendHID()
    case .events:
      methodUsed = "event"
      if Self.gatedByFirstMouse(a, foreground: false), droppedByWebKitFirstMouse(actedOn ?? element, in: w) {
        throw Self.firstMouseRefusal(w, acted)
      }
      probeBefore()
      if a.op == .type {
        try checkKeyWindow(w)
        typeTarget = try resolveTypeTarget(a, element: element, info: elementInfo, window: w, d, went: &acted)
        let paste = try tryAtomicPasteType(a, w, target: typeTarget, focusedNow: false, start: start, foreground: false, d)
        if paste.pasted {
          pastedType = true
          methodUsed = "ax_menu"; extra["fallback"] = "paste"
          if let path = paste.path { extra["menu_item"] = path }
          if let changed = paste.changed { axEffect = changed ? .changed : .noEffect }
        } else {
          menuItems = try sendEvents(a, w, element: element, globalPoint: globalPoint, start: start, foreground: false, d)
        }
      } else {
        menuItems = try sendEvents(a, w, element: element, globalPoint: globalPoint, start: start, foreground: false, d)
      }
    case .focusThenEvents:
      methodUsed = "event"
      do {
        try checkKeyWindow(w)   // before focusing, so a refused type moves nothing
      } catch let refused as ScreenError where refused.code == .needsForeground {
        // Typing by ref into a window that is not the app's key window: accessibility focus alone leaves the keyboard
        // where it was, so the middle of the field gets a window-targeted click, then the key window is read again.
        // Only where the app names another window as the one with its keyboard. One that does not say which window
        // has it gets no focus write and no click: nothing read after them would tell where the keys go, so the
        // refusal stays the one that sent nothing.
        // And never under a modal window of the app, which keeps the keyboard whatever is clicked behind it.
        guard a.op == .type, !Self.heldByModalWindow(refused), let element, let info = elementInfo, keysGoToAnotherWindow(w),
              try focusFieldByClick(a, w, element, info, start: start, d) else { throw refused }
        // The click went. A window that is still not key gets no key, and the refusal says that a click did go.
        do { try checkKeyWindow(w) } catch let still as ScreenError where still.code == .needsForeground { throw stillNotKey(w, still) }
        extra["focus_click"] = true
      }
      d.left = true
      // Text for a text field has its own ladder (focusForKeys). Keys aimed at a ref, and text for anything else,
      // go only on the app's own word for where its keyboard is after the write (keyboardTo).
      if let element {
        if Self.confirmsFocus(a, elementInfo) { try focusForKeys(a, w, element, elementInfo, start: start, foreground: false, d, &extra) }
        else { try keyboardTo(element, elementInfo, a, w, start: start, foreground: false, d, &extra) }
      }
      if a.op == .type {
        typeTarget = try resolveTypeTarget(a, element: element, info: elementInfo, window: w, d, went: &acted)
        let paste = try tryAtomicPasteType(a, w, target: typeTarget, focusedNow: element != nil, start: start, foreground: false, d)
        if paste.pasted {
          pastedType = true
          methodUsed = "ax_menu"; extra["fallback"] = "paste"
          if let path = paste.path { extra["menu_item"] = path }
          if let changed = paste.changed { axEffect = changed ? .changed : .noEffect }
        } else {
          menuItems = try sendEvents(a, w, element: element, globalPoint: globalPoint, start: start, foreground: false, d)
        }
      } else {
        menuItems = try sendEvents(a, w, element: element, globalPoint: globalPoint, start: start, foreground: false, d)
      }
    case .foreground:
      methodUsed = "foreground"
      if a.op == .focus {
        // Focus with no target: the window itself comes forward, and no input follows.
        let wasFront = isFront(w, keyboard: false)
        focusReport.took = try bringForward(w, keyboard: false, d, agent: lease.agent.id, since: start)
        axEffect = focusReport.took || (!wasFront && isFront(w, keyboard: false)) ? .changed : .noEffect
        break
      }
      // Check before raising the window so an existing cover can be refused without taking focus.
      let checkCover = coverCheck(a, w, element, elementInfo, at: globalPoint)
      try checkCover?()
      focusReport.took = try bringForward(w, keyboard: a.op == .keys || a.op == .type, d, agent: lease.agent.id, since: start)
      // System chrome is over every app window already, whichever app window is under the point.
      if !w.systemChrome, let p = globalPoint, let top = platform.topWindow(at: p), top.pid != w.pid {
        if let b = blockersBefore.first(where: { $0.window.id == top.id }) {
          throw ScreenError(.failed, "\(b.phrase) is in front of the target and takes its input; act in window \(b.window.id) instead",
                            retryable: true, extra: ["blocked_by": b.json])
        }
        throw ScreenError(.failed, "\(top.app) is still in front of the target after raising it", retryable: true)
      }
      // Activation can put a new overlay over a point that was clear a moment ago.
      try checkCover?()
      // Text that names no element was let through with the window's page out of the tree, because a field of the
      // window had the keyboard (above). An app can move its keyboard as its window comes forward, and what has it
      // then may be in the page, which is not back in the tree at once. So the same is asked again here, of the
      // window in front and before any key: the text goes on only while a field of the window has the keyboard.
      if unseenPage != nil, !keyboardIsInAField(w) { throw Self.keyboardLeftTheField(w, a) }
      // A type into a text field gets its focus from the ladder below, which writes nothing to a field the app
      // already names. Everything else keeps the write, and is held to it in front as it is behind: an element that
      // refuses the write, or that the app does not name as its keyboard focus after it, gets no key (keyboardTo).
      if let element, a.op == .type || a.op == .keys, !Self.confirmsFocus(a, elementInfo) {
        try keyboardTo(element, elementInfo, a, w, start: start, foreground: true, d, &extra)
      }
      // Put the pointer back, unless the user has taken the mouse meanwhile.
      defer { if let pointerBefore, !leases.userInputSince(start, window: a.window, foreground: true) { platform.warp(pointerBefore) } }
      if let element, Self.confirmsFocus(a, elementInfo) {
        try focusForKeys(a, w, element, elementInfo, start: start, foreground: true, d, &extra)
      }
      probeBefore()
      if a.op == .type {
        typeTarget = try resolveTypeTarget(a, element: element, info: elementInfo, window: w, d, went: &acted)
        let paste = try tryAtomicPasteType(a, w, target: typeTarget, focusedNow: element != nil, start: start, foreground: true, d)
        if paste.pasted {
          pastedType = true
          extra["fallback"] = "paste"
          if let path = paste.path { extra["menu_item"] = path }
          if let changed = paste.changed { axEffect = changed ? .changed : .noEffect }
        } else {
          try sendEvents(a, w, element: element, globalPoint: globalPoint, start: start, foreground: true, d)
        }
      } else {
        try sendEvents(a, w, element: element, globalPoint: globalPoint, start: start, foreground: true, d)
      }
    }
    // Keys with no target went to whatever had the keyboard, and the sender looked at what that was.
    if acted == nil, let keyboard = d.keyboard { acted = keyboard }

    timing.mark(.input)
    // A Settings window can accept the user's typing even during the settle delay.
    if menuBar, !foreground {
      restoreFocus()
      var remaining = a.settle
      while remaining > lateFocusPoll {
        platform.pause(lateFocusPoll)
        remaining -= lateFocusPoll
        restoreFocus()
      }
      platform.pause(remaining)
    } else {
      platform.pause(a.settle)
    }
    timing.mark(.settle)

    // Some responders return attributeUnsupported after dismissing their sheet. Only report the
    // observed dismissal. A stale ref, a failed read or a different window closing alone proves nothing.
    var evidence = Evidence()
    if let press = pendingSheetPress {
      let visible = platform.appWindows(pid: w.pid)
      if visible.contains(press.owner), !visible.contains(press.sheet),
         case .gone = platform.liveInfo(press.button),
         // A click can land on the sheet and Escape on its owner. Only one may be leased.
         !leases.userActiveSince(start) {
        evidence.changed(press.sheet == w.id ? .windowClosed : .windows)
      } else {
        try check(press.result, "AXPress")
      }
    }
    // A row can answer its open the same way after it opened, in any app; an Open panel always does. A folder's row
    // is gone once its contents are listed. A file's row can still answer, but its sheet has left the screen and
    // the window under it has not: a switch of Spaces takes both. Anything else stays uncertain, a sidebar folder
    // too, since its row answers opened or not.
    if let open = pendingOpen {
      func seen() -> Basis? {
        if case .gone = platform.liveInfo(element!) { return .gone }
        guard let panel = open.panel else { return nil }
        let visible = platform.appWindows(pid: w.pid)
        guard visible.contains(panel.owner), !visible.contains(panel.sheet) else { return nil }
        return panel.sheet == w.id ? .windowClosed : .windows
      }
      var change = seen()
      // A panel takes a moment to leave the screen.
      for _ in 0..<5 where change == nil { platform.pause(Effect.lateLookGap); change = seen() }
      if let change, !leases.userActiveSince(start) { evidence.changed(change) } else { try check(open.result, "AXOpen") }
    }

    // What the ladder's click did, from its control's state before and after.
    var ladderClosed = false
    if let ladder {
      let now = platform.state(ladder.control)
      axEffect = Effect.ax(before: ladderBefore, after: now, targeted: targeted)
      ladderClosed = ladderWatched && now?.expanded == false
    }
    // What a state verb did, and the state it names, from the element as it reads now.
    if let verbAnswer {
      let r = verbAnswer()
      axEffect = r.effect; for (k, v) in r.extra { extra[k] = v }
    }

    // Typing by events into a text field is read back. Once the keys have gone nothing else carries the text: an
    // insert or a paste on top of keys that left the field as it was could land the text twice. A one-line field
    // always shows what is typed into it, so one that reads as before is a miss and the caller reads the window; a
    // text area need not (a terminal, a code editor that keeps its text out of its accessibility value), so its
    // silence says nothing about the keys and the effect is unknown, never no_effect: that word is for input that
    // was seen to change nothing, as keys typed over a selection that already was the text. When the keys did
    // change the field, the readback is checked for corruption (such as macOS Text Replacement expanding
    // mid-stream, or dropped keys). A text area that held text is held to how much it grew and no more, except for
    // a text that was kept from pasting: that one must account for the change there too, as a paste would have put
    // it in whole. A field that was empty is repaired through its selection, but only while the
    // app names it as its keyboard focus, and only if it named no other element at any look while the keys went
    // (every few characters and after the last): the repair writes the whole text, and keys that went to another
    // element have left part of it there, also when the keyboard is back on the field by now. Anything else fails
    // honestly with value_mismatch.
    // A text whose paste the pasteboard itself held back (pasteHeldBack) is held as one kept from pasting is, in a
    // text area and where it was sent with no target: the same text is pasted whole while the pasteboard can be
    // used, and an answer of ok must not mean less while it cannot.
    // A Tab or Return can commit and clear the initial field. Its value cannot justify replaying a sequence.
    var unshown: P.Element?   // the text area the keys went to, when it reads as it did before
    if a.op == .type, !pastedType, let text = a.text, !text.isEmpty,
       !text.contains(where: Self.movesFocus), let target = typeTarget, let before = target.before {
      // Text with no target is read where the app still names the element it named before the keys. A text whose
      // paste the pasteboard held back is read there all the same, as its paste would have been (pasteRead): where
      // the app names another element by now, the refusal says which (refuseKeysPastField, and movedTo below).
      let named = element != nil || platform.focusedElement(pid: w.pid) == target.element
      let stillSameTarget = named || Self.pasteHeldBack(d)
      if !named, stillSameTarget { try refuseKeysPastField(target.element, before: before, text: text, selected: target.selected, in: w, d) }
      if stillSameTarget {
        var after = platform.value(target.element)
        // An app can be a long way behind the keys of a long text. What it has still to take in is not lost.
        func rest(_ now: String?) throws -> String? {
          try waitForRest(target.element, now: now, start: start, a, foreground, app: w.app) {
            TypedReadback.arriving(before: before, typed: text, now: $0, selected: target.selected)
          }
        }
        if d.typed > 0 { after = try rest(after) }
        func unchanged() -> Bool { after.map { Self.sameText($0, before) } ?? false }
        let over = TypedReadback.typedOver(before: before, typed: text, selected: target.selected)
        let mirrors = mirrorsTyping(target.element, elementInfo)
        if d.typed > 0, unchanged(), !over, mirrors {
          // A slow app gets half a second to show the keys before they count as lost.
          // The first of them to show is not all of them.
          if let changed = waitForChange(target.element, from: before) { after = try rest(changed) }
          if unchanged() {
            // The refusal names what a look found: the element the app names as its keyboard focus now, or one it
            // named while the keys went. That is where the text may be.
            var watch = FieldWatch<P.Element>()
            let movedTo = fieldFocus(target.element, pid: w.pid, &watch) == .elsewhere ? watch.other.flatMap { platform.info($0) }.map(Self.called) : nil
            throw Self.typedNowhere(pasted: false, app: w.app, movedTo: movedTo, strayedTo: d.strayed)
          }
        }
        if (methodUsed == "event" || methodUsed == "foreground"),
           let current = after, !unchanged(),
           let wrong = TypedReadback.mismatch(before: before, typed: text, after: current, role: elementInfo?.role ?? "",
                                              whole: d.pasteWithheld || Self.pasteHeldBack(d)) {
          var watch = FieldWatch<P.Element>()
          let focus = fieldFocus(target.element, pid: w.pid, &watch)
          if before.isEmpty, a.method != .event, focus == .onField, d.strayed == nil,
             try theRepairMayGo(start, a, foreground),
             d.went(platform.replaceTextViaSelection(target.element, text)) == .ok, waitForText(target.element, text) {
            if !foreground { methodUsed = "ax"; extra["fallback"] = "selected_text" }
            extra["repaired"] = true
            after = platform.value(target.element)
          } else {
            let movedTo = focus == .elsewhere ? watch.other.flatMap { platform.info($0) }.map(Self.called) : nil
            throw Self.valueMismatch(expected: text, actual: current, wrong, app: w.app, movedTo: movedTo, strayedTo: d.strayed)
          }
        }
        if after != nil {
          if !unchanged() { axEffect = .changed }
          else if over || mirrors || d.typed == 0 { axEffect = .noEffect }
          else { axEffect = .unknown; unshown = target.element }
        }
      }
    }

    if a.confirm, let element, let info = elementInfo {
      // The settle time and the looks at the field lie between what the act sent and its confirm. What comes in
      // that time holds the confirm, and the refusal says what the act has left behind: the value or the text
      // went, and nothing was submitted.
      try holdTheWrite(start, a, foreground, behind: d.sent ? Self.sentNotSubmitted(a.op) : nil)
      // Keys that a text area does not show may be in it or not. Nothing is submitted on that, and the refusal
      // says what is known: the keys went.
      // Pasting skips key readback. Without a visible change, neither AXConfirm nor Return is safe.
      if unshown == element || (pastedType && axEffect == nil) {
        let unseen = Self.keysUnseen(info, pasted: pastedType, app: w.app, strayedTo: d.strayed)
        throw ScreenError(unseen.code, "nothing was submitted: \(unseen.detail)", retryable: unseen.retryable, extra: unseen.extra)
      }
      // Nor is a text whose paste the pasteboard held back, where its field could not be read before the keys or
      // after them: the paste it would have been is not submitted there (above), and of the keys as little is known.
      if a.op == .type, !pastedType, axEffect == nil, Self.pasteHeldBack(d) { throw Self.typedUnread(info) }
      if axEffect == .noEffect || (a.op == .setValue && !info.secure && ValueVerdict.judge(before: stateBefore?.value, after: platform.value(element) ?? "", wanted: a.text ?? "", role: info.role, subrole: info.subrole) != .holds) {
        throw Self.notSubmitted(info, before: stateBefore?.value, now: info.secure ? nil : platform.value(element), wanted: a.text ?? "",
                                keysWent: d.typed > 0 || pastedType || extra["fallback"] as? String == "paste",
                                pressed: extra["focus_press"] != nil, clicked: extra["focus_click"] != nil,
                                combos: d.combosSent, selected: d.selectionWritten)
      }
      // The window's title as the confirm goes out (`title_at_confirm`). A caller that looks for a new title after a
      // submit compares with this one and not with a title from before the act: the write can change a title too, as
      // a document does when it marks itself edited.
      let hasConfirm = info.actions.contains("AXConfirm")
      var titleAtConfirm = hasConfirm ? platform.window(w.id)?.title : nil
      // AXConfirm targets this exact field, even in a non-key window. Only a definite refusal can fall back to Return.
      let result = hasConfirm ? d.went(platform.perform(element, action: "AXConfirm", timeout: 2)) : .unsupported("no AXConfirm")
      if case .unsupported = result {
        if let dialogWindow = attachedDialogWindow {
          throw attachedDialogPointerRefusal(dialogWindow: dialogWindow, host: w)
        }
        // The confirm action can take two seconds to be refused. The Return that stands in for it is held as it is.
        try holdTheWrite(start, a, foreground, behind: d.sent ? Self.sentNotSubmitted(a.op) : nil)
        if foreground {
          if try bringForward(w, keyboard: true, d, agent: lease.agent.id, since: start) { focusReport.took = true }
          guard platform.focusedWindow(pid: w.pid) == w.id || platform.ownsFocusedWindow(w) else {
            throw ScreenError(.failed, "could not make the window key; nothing was submitted")
          }
        } else {
          // Return would go to the app's key window, which is not this one. The refusal says what it is: the value
          // is written and nothing was submitted, so it needs the foreground, not a generic failure. Writing the same
          // value again is harmless, so a set_value is safe to send again; typed text would be typed twice.
          // Under a modal window of the app the same call would write the value and be held back again: its
          // refusal keeps its own flag.
          do { try checkKeyWindow(w) } catch let e as ScreenError where e.code == .needsForeground {
            throw ScreenError(.needsForeground, "nothing was submitted: \(e.detail)",
                              retryable: a.op == .setValue && !Self.heldByModalWindow(e) ? true : e.retryable, extra: e.extra)
          }
        }
        // Return goes to whatever has the app's keyboard, so it goes only while the app names the field as its
        // keyboard focus. A field it already names gets the Return with nothing written. Any other is given the
        // focus first, where that is written from here: in a page of a WebKit browser that is not in front the
        // write would bring the browser forward (focusWrite). Where the app does not come to name the field the
        // Return is not sent, and by now the value is written or the text has gone, which the refusal says
        // (keyboardForReturn).
        let keyboard = try keyboardForReturn(a, w, element, info, start: start, foreground: foreground, d, marks: extra)
        var submit = a; submit.op = .keys; submit.keys = [try Keys.parseCombo("return")]
        // Return goes out later than the confirm action would have: the window may have been brought forward since.
        titleAtConfirm = platform.window(w.id)?.title
        try sendEvents(submit, w, element: element, globalPoint: globalPoint, start: start, foreground: foreground, d)
        extra["confirmed"] = "return"
        // What the app named as its keyboard focus when the Return went: the field itself, or an option of its list.
        for (key, said) in keyboard { extra[key] = said }
      } else {
        try check(result, "AXConfirm")
        extra["confirmed"] = "ax_confirm"
      }
      if let titleAtConfirm { extra["title_at_confirm"] = titleAtConfirm }
      axEffect = .unknown    // navigation may replace the field or leave its value unchanged
    }

    // Key combinations pressed through the menu bar: all of them is ax_menu; some is events with the menu items named.
    let pressed = menuItems.compactMap { $0 }
    if !pressed.isEmpty {
      if pressed.count == menuItems.count { methodUsed = "ax_menu" }
      extra["menu_item"] = pressed.count == 1 ? pressed[0] : pressed.joined(separator: "; ")
      if menuItems.count == 1 { extra["matched_menu"] = pressed[0] }
      if menuItems.count > 1 { extra["menu_items"] = menuItems.map { $0 ?? NSNull() as Any } }
    }
    var reply: JSON = ["method_used": methodUsed, "generation": refs.generation(a.window)]
    restoreFocus()
    if let focusBefore, focusBefore == watchPid, leases.userRecentlyActive(now: now()) {
      reply["target_already_front"] = true
    }
    // Raised: a window that was in front of the target and still overlaps it is now behind it. Any background method
    // counts (an AX focus can order a window front too). The user's own input in the window explains a change itself.
    if !coveredBefore.isEmpty, !leases.userInputSince(start, window: a.window, foreground: false),
       let now = platform.window(w.id), !platform.overlapping(now, behind: true).isDisjoint(with: coveredBefore) {
      reply["raised"] = true
    }
    if let acted {
      // A password field is told apart by a mark and never named: its label can say whose password it is, and a
      // caller that keeps the reply (an audit line) would keep that. describe leaves the label out the same way.
      var named: JSON = ["role": AXTree.shortRole(acted.role), "label": acted.secure ? "" : AXTree.displayLabel(acted)]
      if acted.secure { named["secure"] = true }
      reply["acted"] = named
    }
    if let after = platform.window(w.id), after.title != w.title { reply["window_title"] = after.title }

    // The app's focused element once the act has gone: read once, with its error kept, and only when a look below
    // asks for it. Those looks share the one read.
    var focusedAfter: FocusReading<P.Element>?
    func focusAfter() -> FocusReading<P.Element> {
      if let read = focusedAfter { return read }
      let read = platform.focusReading(pid: w.pid)
      focusedAfter = read
      return read
    }
    var cameUp = false   // a window above the app layer came up during the act

    // What the act changed, and what says so (Evidence). First the act's own reading: the state of the element it
    // was aimed at, or what a typed field holds.
    if let axEffect {
      evidence.add(axEffect, plan == .axCancelMenu ? .menu : plan == .foreground && a.op == .focus ? .focus : .state)
    } else if let element, let stateBefore {
      let read = Effect.ax(before: stateBefore, after: platform.state(element), targeted: targeted, focus: plan == .axFocus)
      if plan == .axFocus {
        // Where the keyboard is now: on another element than before or, where the app named none before, on the
        // element asked for or inside it. An element off the branch of the one asked for is not where this act was
        // to put the keyboard: focus that went there shows nothing of what the act is for (FieldFocus).
        let now = focusAfter()
        var moved = false
        if case .named(let named) = now, judged(now, against: element) != .elsewhere {
          if case .named(let was)? = focusedBefore { moved = was != named } else { moved = isInside(named, element) }
        }
        let verdict = Effect.focusAct(flag: read, hadFocus: stateBefore.focused == true, appFocusMoved: moved)
        if let kind = verdict.basis { evidence.add(verdict.effect, kind) }
      } else {
        evidence.add(read, .state)
      }
    }
    // What the ladder saw while it watched stands, whatever its control reads once things have settled: the control
    // open, or something else that changed while the control still read closed. The reply says the second where
    // the control still reads closed now, and never that it opened. A window above the app layer that is not a
    // menu of this window is left to the comparison below, which names the windows.
    switch ladderSeen {
    case .opened?: evidence.changed(.state)
    case .changed(let kinds)?:
      for kind in kinds where kind != .chrome { evidence.changed(kind) }
      if ladderClosed { extra["still_closed"] = true }
    case .focused?, .unread?:
      if ladderClosed { extra["still_closed"] = true }
    case .nothing?, .unjudged?, nil: break
    }
    // A point click that accessibility pressed, selected or focused is read at what it acted on. Only a change
    // counts: an element that reads the same may have answered somewhere else.
    if let picked {
      evidence.add(Effect.ax(before: picked.before, after: platform.state(picked.element), targeted: false, focus: picked.focus), .state)
    }
    // A click or a drag sent as pointer events: the picture before and after.
    func comparePicture() {
      if let before, let lp = probePoint {
        if platform.window(w.id) == nil {
          // The click closed its window (a popover's item, an alert's button): nothing is left to compare, and that is a change.
          evidence.changed(.windowClosed)
        } else if let after = platform.effectProbe(window: w, around: lp) {
          var picture = Effect.picture(before: before, after: after)
          // A view can paint its answer after the settle time: a picture that reads the same gets two more looks
          // before it counts as no effect.
          for _ in 0..<Effect.lateLooks where picture == .same {
            platform.pause(Effect.lateLookGap)
            guard let again = platform.effectProbe(window: w, around: lp) else { break }
            picture = Effect.picture(before: before, after: again)
          }
          switch picture {
          case .near, .window:
            let kind: Basis = picture == .near ? .pixels : .windowPixels
            // The release of a drag sent as window events may never reach the view, and a drag that started and is
            // still held changes the picture too: it settles nothing. The real pointer's release always arrives.
            if a.op == .drag, methodUsed == "event" { evidence.unsettled(kind) } else { evidence.changed(kind) }
          case .same: evidence.same(.pixels)
          case .unreadable: break
          }
        }
      }
    }
    comparePicture()
    // A drag that moved or resized its own window (by the title bar, by an edge) leaves the window's pixels as they
    // were: the frame says what changed.
    if a.op == .drag, let now = platform.window(w.id), now.frame != w.frame { evidence.changed(.windowFrame) }
    if let chromeBefore {
      var after = platform.chromeWindows()
      // A panel animates in or out (Control Center: about 0.2 s to open, 0.35 s to close): a few more looks before
      // the action is called ineffective. A context menu is quicker, and only a context click waits for one.
      if after == chromeBefore, evidence.effect != .changed {
        let (looks, gap) = w.systemChrome ? (8, 0.05) : (context ? (4, 0.03) : (0, 0))
        for _ in 0..<looks {
          platform.pause(gap)
          if menuBar { restoreFocus() }
          after = platform.chromeWindows()
          if after != chromeBefore { break }
        }
      }
      if let c = StatusBar.changes(before: chromeBefore, after: after) {
        evidence.changed(.chrome)
        if !c.opened.isEmpty { reply["chrome_opened"] = c.opened.map(Int.init); cameUp = true }
        if !c.closed.isEmpty { reply["chrome_closed"] = c.closed.map(Int.init) }
      }
    }
    // What pixels near the point miss: a menu that opened, or keyboard focus that moved to another element.
    //
    // A context click is asked for its menu where nothing was seen to change, and also where a window above the app
    // came up. That window is the click's menu, or it is something that came up beside the click (a tooltip, a
    // banner). The reply says what the read found (context_menu), and a false there says no more than that: the
    // read is one look at a bounded part of what the app lists (openMenu), so a menu can be up beside a false.
    // System chrome is read as it was and says nothing of it: what a click there opens is a panel of its own, which
    // is no menu to accessibility.
    if menuBefore == false, evidence.effect != .changed || (cameUp && !w.systemChrome) {
      let menu = platform.openMenu(window: w) != nil
      if menu { evidence.changed(.menu) }
      if !w.systemChrome { reply["context_menu"] = menu }
    }
    // Focus that appeared or went counts only against a definite no_effect, and only on the app's own word both
    // times: a read that failed is no answer, before the click or after it. It is no word that nothing moved
    // either. Where the app answered one of the two reads and not the other, what the click did to the keyboard
    // is missing, not seen: a click can start work that keeps its app from answering. Against a picture that read
    // the same that is not no_effect, which asks for the click again. The click is not settled, the focus is what
    // that rests on, and the reply says that a read of it failed (focus_unread, below): where the keyboard is now
    // is not known from this reply. Where the app answered neither read, nothing sets the click apart from one in
    // an app that never answers that read, and the picture decides as it did. Focus is still read when all that
    // changed so far is elsewhere, so the verdict says everything it rests on.
    var focusHalfRead = false   // the app answered one of the two reads of its focus around the click, not both
    if !evidence.changedAtTarget, pointerClick, let focusedBefore {
      switch (focusedBefore, focusAfter()) {
      case (.named(let was), .named(let named)): if was != named { evidence.changed(.focus) }
      case (.named, .nothing), (.nothing, .named): if evidence.effect == .noEffect { evidence.changed(.focus) }
      case (.named, .unread), (.nothing, .unread), (.unread, .named), (.unread, .nothing):
        if evidence.effect == .noEffect { evidence.unsettled(.focus); focusHalfRead = true }
      case (.nothing, .nothing), (.unread, .unread): break
      }
    }
    // Another window of the app came or went while the target stayed on screen. That counts against a state or a
    // picture that stayed the same, too.
    if !evidence.changedAtTarget, let othersBefore {
      let now = platform.appWindows(pid: w.pid)
      if now.contains(w.id), now.subtracting([w.id]) != othersBefore { evidence.changed(.windows) }
    }
    // The window's own title, for a click that went as pointer events: only such a click has a picture that can
    // read the same. A new title beside that picture is not no effect, which asks for the click again: a page that
    // counts its clicks in the title and paints nothing answered the click all the same. It is no change either.
    // The title is compared with the one read before the cursor set out, and a window can change its title with no
    // click arriving, as a page does that is still loading or that counts by itself. So the click is not settled,
    // the title is what that rests on, and the reply carries it (window_title), also when it is new only by now.
    if pointerClick, evidence.effect == .noEffect, let now = platform.window(w.id), now.title != w.title {
      evidence.unsettled(.title)
      reply["window_title"] = now.title
    }
    // An accessibility press or action says it was delivered, not what it did. Where the state of what it pressed
    // says nothing, that element and its window are read once more: an element that is gone or renamed, a window
    // that closed, was minimized, moved or retitled, and keyboard focus that went to something else each show it did
    // something. None of them missing shows that it did not.
    let aimed: (element: P.Element, info: NodeInfo, before: AXState?)? = picked.map { ($0.element, $0.info, $0.before) }
      ?? ladder.map { ($0.control, $0.info, ladderBefore) }
      ?? (pressedByRef ? element.flatMap { e in elementInfo.map { (e, $0, stateBefore) } } : nil)
    if evidence.effect == .unknown, evidence.unsettled.isEmpty, methodUsed == "ax" || methodUsed == "ax_focus_key", let aimed {
      if let now = platform.window(w.id) {
        switch platform.liveInfo(aimed.element) {
        // Gone only where it answered before the act: an element that never did says nothing by not answering now.
        case .gone: if aimed.before != nil { evidence.changed(.gone) }
        case .ok(let info): if info.label != aimed.info.label { evidence.changed(.label) }
        case .denied, .unresponsive: break
        }
        if now.minimized { evidence.changed(.windowMinimized) }
        if now.frame != w.frame { evidence.changed(.windowFrame) }
        if now.title != w.title { evidence.changed(.title) }
      } else {
        evidence.changed(.windowClosed)
      }
      // Focus on what was pressed, inside it or around it is the press itself, not what it led to.
      if !pointerClick, case .named(let was)? = focusedBefore, case .named(let now) = focusAfter(), now != was,
         !isInside(now, aimed.element), !isInside(aimed.element, now) {
        evidence.changed(.focus)
      }
    }
    // What ended the ladder's watch without showing what the click did: keyboard focus on the control itself, which
    // is the click arriving, and a window above the app layer that came and has gone again.
    if ladderSeen == .focused { evidence.unsettled(.focus) }
    if case .changed(let kinds)? = ladderSeen, kinds.contains(.chrome) { evidence.unsettled(.chrome) }
    // Where the app says its keyboard is now, set against what the act was aimed at (KeyboardAfter). Keys sent to
    // the app with no target go there, whatever this act was aimed at, so a caller that sends some next reads here
    // whether the act put the keyboard where they were planned. It is the one read of the app's focused element the
    // looks above share, and nothing is said where the app did not answer. System chrome is left out: what a click
    // there opens belongs to no accessibility window, and often to another process.
    if a.op == .click || a.op == .press || a.op == .focus, !w.systemChrome, let actedOn, let acted,
       let word = keyboardAfter(focusAfter(), on: actedOn, acted) {
      reply["keyboard"] = word.rawValue
    }
    var effect = evidence.effect, basis = evidence.basis
    if let header, methodUsed == "ax" {
      reply["column_header"] = true
      if let after = platform.columnHeader(header.element) {
        effect = header.before.effect(after: after)
        if let direction = after.direction { reply["sort_direction"] = direction }
      } else { effect = .unknown }
      basis = effect == .unknown ? [] : [.sort]
    }
    // A click on a prompt answers by what became of the prompt. One by hid that shows no change is
    // `consent_unreachable`: never sent again here, and never read as an answer.
    if consentClick || a.method == .hid {
      if platform.window(w.id) == nil { evidence.changed(.windowClosed) }
      effect = evidence.effect
      basis = evidence.basis
      if w.consentPrompt, methodUsed == "hid", effect != .changed {
        reply["reason"] = "consent_unreachable"
        reply["retryable"] = false
      }
    }
    reply["effect"] = effect.rawValue
    // What the verdict rests on, when it rests on anything.
    if !basis.isEmpty { reply["basis"] = basis.map(\.rawValue) }
    // That a read of the keyboard focus failed on one side of the click is said where the click stayed unsettled.
    // Another window of the app that came or went since that look is a change, and the reply names it instead.
    if focusHalfRead, effect == .unknown { reply["focus_unread"] = true }
    if !blockersBefore.isEmpty {
      // Where the input went: keys to the keyboard's owner; a pointer event to whatever is under its point. An
      // accessibility press reaches its element through any window in front, so only a modal one can block it.
      let input: Blocker.Input = (a.op == .keys || a.op == .type)
        ? .keyboard(keyWindow: platform.focusedWindow(pid: w.pid), keyboardPid: platform.keyboardFocusPid())
        : .pointer(methodUsed == "event" || methodUsed == "foreground" || methodUsed == "hid" ? globalPoint : nil)
      if let b = Blocker.pick(before: blockersBefore, after: platform.blockers(w), target: w, effect: effect, input: input) {
        reply["blocked_by"] = b.json
      }
    }
    // Prefer the actual intercepting window. Otherwise the prompt itself is still blocking progress.
    if reply["reason"] as? String == "consent_unreachable", reply["blocked_by"] == nil {
      reply["blocked_by"] = ["window": Int(w.id), "app": w.app, "bundle": w.bundle] as JSON
    }
    // A dialog open over the window now, whether this act raised it or it was there: the next step is in it, or is a
    // person's to take. A dialog can be drawn inside the window, where no window list shows it, and an accessibility
    // press reaches what is behind it all the same, so the reply is the one place that says so. Asked after what can
    // raise one. Not said of the dialog the act was aimed into: whoever sent that knows of it.
    if d.sent, !w.systemChrome, [.click, .press, .action, .keys].contains(a.op) || a.confirm, platform.window(w.id) != nil {
      let aimed = actedOn, aimedFrame = acted?.frame
      let open = platform.openDialog(over: w) { [self] dialog, info in
        // Where the frames say that the element is outside, its parents are not asked: a page that shows an alert
        // answers nothing until the alert is gone.
        if let aimedFrame, let frame = info.frame, !frame.intersects(aimedFrame) { return false }
        return aimed.map { isInside($0, dialog, levels: 24) } ?? false
      }
      if let open {
        var said: JSON = ["ref": refs.ref(for: open.element, window: w.id, info: open.info), "role": AXTree.shortRole(open.info.role)]
        let label = AXTree.clean(AXTree.displayLabel(open.info), 200)
        if !label.isEmpty { said["label"] = label }
        reply["open_dialog"] = said
      }
    }
    // A menu holds the whole desktop's keyboard while it is up, whichever app stays in front: that is focus taken
    // too, and given back only once the menu is closed.
    let tookFocus = focusReport.took || menuReleased != nil || (foreground && saysInherited(agent: lease.agent.id))
    reply["took_focus"] = tookFocus
    // Foreground focus belongs to the lease. Only foregroundEnded can report its handback.
    if !foreground && tookFocus {
      let frontIsBack = !focusReport.took || focusReport.restored
      let menuIsGone = menuReleased ?? true
      reply["focus_restored"] = frontIsBack && menuIsGone
      if !frontIsBack, let focusLeft { reply["focus_note"] = focusLeft.note }
    }
    for (k, v) in extra { reply[k] = v }
    // Where the time went, in whole milliseconds. Only a reply has it: an act that is refused or fails says none.
    timing.mark(.evidence)
    reply["timing"] = timing.json
    replied = true
    return reply
  }

  /// Whether `w` is the window in front: its app has focus, it (or its sheet) is the key window, and no other app's
  /// window covers it. A pid check, never a bundle one: one app can run several processes with the same bundle. An
  /// Open or Save panel's process (AppKit's XPC service) never becomes the focused app: for pointer input a panel is
  /// in front when nothing of another process covers it, and for keyboard input only when its process also owns the
  /// keyboard focus (another app can hold it on another display while the panel sits uncovered).
  private func isFront(_ w: WindowInfo, keyboard: Bool) -> Bool {
    // System chrome is never activated or raised: it is over the app windows as it stands.
    if w.systemChrome { return true }
    guard platform.overlapping(w, behind: false).isEmpty else { return false }
    if w.bundle == Stacking.openSavePanelBundle {
      // AppKit can give a sibling panel in this same service process the keyboard.
      return !keyboard || (platform.keyboardFocusPid() == w.pid && otherKeyWindow(w) == nil)
    }
    guard platform.focusedPid() == w.pid else { return false }
    if let key = platform.focusedWindow(pid: w.pid) { return key == w.id || platform.ownsFocusedWindow(w) }
    // No known key sibling. Raising Finder here dismisses inline rename, but a
    // non-overlapping sibling can still be ahead of us on another display.
    return w.onscreen && !w.minimized && platform.frontmostWindow(pid: w.pid) == w.id
  }

  /// The app's key window, when it is known and is neither `w` nor a sheet of it: keys would go there.
  private func otherKeyWindow(_ w: WindowInfo) -> UInt32? {
    guard let k = platform.focusedWindow(pid: w.pid), k != w.id, !platform.ownsFocusedWindow(w) else { return nil }
    return k
  }

  /// What stands between `w` and keys sent to its app, by one read of the app's focused window. Where the app names
  /// one, it is that window when it is neither `w` nor a sheet of it (otherKeyWindow). Where it names none, it is a
  /// dialog of the app in front of `w` (dialogInFront), which is looked for only when `dialogs` says so: keys are
  /// asked this, a pointer is not. The windows in front are read only where no focused window is named, so an app
  /// that names one costs this one read and no more.
  private func keysElsewhere(_ w: WindowInfo, dialogs: Bool = true) -> (keyWindow: UInt32?, dialog: Blocker?) {
    guard let k = platform.focusedWindow(pid: w.pid) else { return (nil, dialogs ? dialogInFront(w) : nil) }
    return (k != w.id && !platform.ownsFocusedWindow(w) ? k : nil, nil)
  }

  /// Activates the target's process and raises its window, then waits up to a second for it to come forward: focus on
  /// its pid and, for keyboard input, the window key (a sibling left key would take the keys); for an Open or Save
  /// panel, nothing covering it and, for keyboard input, its process owning the keyboard. True when focus moved to the
  /// target's app; false when it was in front already. Throws, before the input it was asked forward for, when it
  /// never came forward. An app that does not say which window is key is taken at its pid: foreground is the way
  /// into apps with little accessibility.
  ///
  /// A window can be asked forward after input of the same act went: for the Return of a `confirm`, once the value
  /// is written or the text typed, and for the keys that follow a write the field did not take. That input stays,
  /// so the refusal does not say that nothing was sent. It says that the rest was not, and it is one to send again
  /// only for an act that writes a whole value, which leaves the same value however often it is sent. Any other act
  /// would send its input a second time: its refusal is not retryable, and where it has no reason of its own it
  /// names the one a caller reads the window for, the keyboard having left the window midway (`focus_changed`).
  private func bringForward(_ w: WindowInfo, keyboard: Bool, _ d: Delivery, agent: String, since start: Date) throws -> Bool {
    // An app that came forward by its own doing since the hold began is not where the person was (claimOwedFront).
    // A watch that went on under the hold ends here, and what it owed is looked at with the rest.
    holdTakesOverItsWatches()
    claimOwedFront(agent: agent)
    if isFront(w, keyboard: keyboard) { return false }
    let nothing = d.nothingSent
    func held(_ detail: String, retryable: Bool = true, extra: JSON = [:]) -> ScreenError {
      guard d.sent, !d.rewrites else { return ScreenError(.failed, detail, retryable: retryable, extra: extra) }
      return ScreenError(.failed, detail, retryable: false, extra: extra.merging(["reason": "focus_changed"]) { own, _ in own })
    }
    let panel = w.bundle == Stacking.openSavePanelBundle
    let before = platform.focusedPid()
    // Where the app does not say which window has its keyboard, a dialog of the app in front of the window keeps the
    // keys when the window comes forward, and no look after the raise tells that it did: such an app is taken at
    // its pid. So keys are refused for it here, before anything is raised (dialogInFront).
    let elsewhere = keysElsewhere(w, dialogs: keyboard)
    if let dialog = elsewhere.dialog { throw Self.keysBehindDialog(dialog, w, inFront: true) }
    let keyBefore = elsewhere.keyWindow   // the window of this app that has the keyboard now, when it is another one
    if keyboard, keyBefore != nil, let refused = popoverKeys(w) { throw refused }
    func arrived() -> Bool {
      if panel { return isFront(w, keyboard: keyboard) }
      return platform.focusedPid() == w.pid && (!keyboard || otherKeyWindow(w) == nil)
    }
    // A window is asked forward only under a foreground hold of the agent's, which hands the front back as it
    // ends. The looks an act takes on its way here take time in which that hold can end, so it is asked for right
    // before the raise, and nothing is brought forward without it. That narrows the gap and does not close it, so
    // it is asked for again once the app has come, before anything is done in it. A hold that ends in between
    // cannot hand back a window that is still on its way, and leaves the front to this act (foregroundHandback):
    // counted from here, the act hands the front back as it leaves, and its own answer says what became of it
    // (`Delivery.front`), since the end of the hold said nothing.
    raiseBegan(agent)
    defer { if let said = raiseEnded(agent), let restored = said.restored { d.front = (restored, said.note) } }
    try askForHold(of: agent)
    d.left = true
    _ = platform.activate(pid: w.pid)
    _ = platform.raise(window: w)
    for i in 0..<10 {
      platform.pause(0.1)
      if arrived() { break }
      if i == 4 { _ = platform.activate(pid: w.pid); _ = platform.raise(window: w) }   // one more ask, as apps can miss the first
    }
    if panel {
      guard platform.overlapping(w, behind: false).isEmpty else {
        throw held("the \(w.app) window \(w.id) is still covered; \(nothing)")
      }
      if keyboard, platform.keyboardFocusPid() == w.pid, let sibling = otherKeyWindow(w) {
        // The keys would go to another window of the panel's process: the reason a caller reads for that.
        throw held("window \(sibling) still has the keyboard instead of panel \(w.id). \(nothing.prefix(1).uppercased())\(nothing.dropFirst())",
                   extra: ["reason": "key_window"])
      }
      guard isFront(w, keyboard: keyboard) else {
        throw held("the \(w.app) window \(w.id) does not have the keyboard (another app does); \(nothing). Click in it with method foreground first")
      }
      return false
    }
    guard platform.focusedPid() == w.pid else {
      throw held("\(w.app) (pid \(w.pid)) did not come forward; \(nothing)")
    }
    // Even a failed keyboard raise may already have activated the process. Record it before the key-window check.
    if before != w.pid { noteForegroundTook(agent: agent, brought: w.pid, over: before, since: start) }
    if let keyBefore { noteKeyWindowTaken(agent: agent, pid: w.pid, raised: w.id, over: keyBefore, front: before, since: start) }
    try askForHold(of: agent)
    if keyboard, let k = otherKeyWindow(w) {
      if let b = Blocker.holdingKeys(platform.blockers(w), keyWindow: k)?.keptThroughRaise {
        // A modal window keeps the keyboard however often the window behind it is raised: the same call would end
        // the same way, so it is not one to send again, and it names the reason a caller acts on (checkKeyWindow).
        // Any other window that kept it may give it up the next time.
        if b.modal {
          throw held("\(b.phrase) is a dialog and still has the keyboard instead of window \(w.id); \(nothing). Act in window \(b.window.id) instead",
                     retryable: false, extra: ["reason": "blocked", "blocked_by": b.json])
        }
        throw held("\(b.phrase) still has the keyboard instead of window \(w.id); \(nothing). Act in window \(b.window.id) instead",
                   extra: ["blocked_by": b.json])
      }
      throw held("window \(k) of \(w.app) stayed the key window after raising window \(w.id); \(nothing)")
    }
    // A dialog that came up with the raise (an app can ask about its document as it becomes active) has the keys
    // of an app that names no focused window now, as one that stood there before the raise does: asked once more
    // before any key. What the app said before the raise does not count for this. One that named a window then
    // and names none now, or whose read fails now, is taken at its pid from here on like one that never named any.
    if keyboard, let dialog = keysElsewhere(w).dialog { throw Self.keysBehindDialog(dialog, w, inFront: true) }
    return before != w.pid
  }

  // MARK: foreground handoff

  /// Grants the foreground lease `l`, asking the user first when active. The prompt appears when all of these
  /// hold: the caller did not turn the prompt off (`prompt`), the helper was not started with
  /// CLARA_SCREEN_NO_PROMPT=1, the user used the Mac within LeaseTable.userRecent, and the agent has no "Allow 60s" still
  /// running. Otherwise the lease is granted at once, so unattended runs never wait on anyone. Renewing a lease
  /// already held never asks again. Deny refuses with user_denied; no answer refuses with user_active, which can be
  /// sent again.
  ///
  /// `client` is the connection that asks and `connected` says which clients are still there: the lease is that
  /// client's, ends with it, and gives way to another client like a window lease (LeaseTable.set).
  @discardableResult
  public func setForegroundLease(_ l: Lease, prompt: Bool = true, reason: String? = nil, client: String? = nil,
                                 connected: (String) -> Bool = { _ in true }) throws -> (displaced: [Lease], grant: ForegroundGrant) {
    precondition(l.foreground, "setForegroundLease takes the foreground lease")
    let why = reason.map { AXTree.clean($0.trimmingCharacters(in: .whitespacesAndNewlines), 120) }.flatMap { $0.isEmpty ? nil : $0 }
    // Refusals that need no answer from the user come first, so the user is never asked about a request that cannot stand.
    guard leases.armed else { throw ScreenError(.stopped, "Screen control is stopped. The user can re-arm it") }
    if let client, !connected(client) { throw LeaseTable.clientGone }
    if let held = leases.foregroundRefusal(against: l.id, client: client, now: now(), connected: connected) { throw held }
    let grant = try foregroundGrant(l.agent, renewing: leases.foregroundLease?.id == l.id, prompt: prompt, reason: why)
    if grant == .allowOnce || grant == .allowTimed { leases.forgiveForegroundInput(now: now(), grace: foregroundApprovalGrace) }
    // An act of this agent may just have made an app come forward by the app's own doing, or may yet, with the
    // watch that would hand the front back still running. This hold ends that watch, so it takes over what the
    // watch owed: it gives the front back to where the person was when it ends, as if its own raise had taken it.
    // Read before the lease is set, which is what ends a watch at its next look.
    let owed = watchLock.withLock { owedHandbacks(of: l.agent.id) }
    // The table decides again, under its lock: the person may have taken a while to answer.
    let displaced = try leases.set(l, client: client, now: now(), connected: connected)
    // Whether this is the hold that stood, told of again: it takes nothing over from a watch.
    var stood = false
    foregroundLock.withLock {
      let approved = grant == .allowOnce || grant == .allowTimed
      if var h = foregroundHolds[l.id], grant == .renewed {
        if let why { h.reason = why }
        foregroundHolds[l.id] = h
        stood = true
      } else {
        var h = ForegroundHold(agent: l.agent, reason: why, approved: approved, owed: owed)
        // A hold that gave way to this one hands nothing back: by the time it is ended this hold has the foreground
        // (foregroundHandback). The front it took from the person passes to this hold, which hands back there.
        if let gone = displaced.first(where: \.foreground).flatMap({ foregroundHolds[$0.id] }) {
          h.took = gone.took; h.back = gone.back; h.brought = gone.brought; h.tookAt = gone.tookAt; h.inherited = gone.took
        }
        foregroundHolds[l.id] = h
      }
    }
    // The app may be in front already: looked at now, while the watch's time has not run out.
    claimOwedFront(agent: l.agent.id)
    // What comes forward under the foreground lease is on purpose (screen_open with foreground: true launches under it).
    // Not at a word of a hold that stood: it took nothing over just now, and the watch of an act that borrowed
    // the front under it goes on (handsBackUnderItsHold). Any other watch ends at its next look, as under any hold.
    if !stood { endWatches() }
    return (displaced, grant)
  }

  private func foregroundGrant(_ agent: Agent, renewing: Bool, prompt: Bool, reason: String?) throws -> ForegroundGrant {
    if renewing { return .renewed }
    if !prompt || !promptsForForeground { return .noPrompt }
    if hasForegroundGrant(agent.id) { return .timedGrant }
    if !leases.userRecentlyActive(now: now()) { return .idle }
    promptLock.lock(); defer { promptLock.unlock() }
    // Waiting behind another prompt may have taken a while: the user may have allowed this agent, left, or stopped it all.
    guard leases.armed else { throw ScreenError(.stopped, "Screen control is stopped. The user can re-arm it") }
    if hasForegroundGrant(agent.id) { return .timedGrant }
    switch platform.requestForegroundApproval(agent: agent, reason: reason, timeout: foregroundPromptTimeout) {
    case .allowOnce: return .allowOnce
    case .allowTimed(let seconds):
      let until = now().addingTimeInterval(seconds)
      foregroundLock.withLock { foregroundGrants[agent.id] = until }
      return .allowTimed
    case .deny: throw ScreenError(.userDenied, "The user declined foreground control", retryable: false)
    case .timeout: throw ScreenError(.userActive, "foreground request timed out waiting for the user", retryable: true)
    }
  }

  /// Whether the agent's "Allow 60s" is still running. Grants that ran out are dropped on the way.
  public func hasForegroundGrant(_ agentID: String) -> Bool {
    let t = now()
    return foregroundLock.withLock {
      foregroundGrants = foregroundGrants.filter { $0.value > t }
      return foregroundGrants[agentID] != nil
    }
  }

  /// The user stopped the agent: its "Allow 60s" ends with it.
  public func revokeForegroundGrant(agent id: String) { foregroundLock.withLock { foregroundGrants[id] = nil } }

  /// The stop key: every timed grant ends and nothing is announced, since the stopped banner says it all.
  public func foregroundStopped() {
    // A stopped helper never leaves a button held down.
    releaseAllPointers()
    foregroundLock.withLock { foregroundGrants = [:]; foregroundHolds = [:]; leftFronts = [:] }
  }

  /// A foreground act by `agent` brought `brought` forward over `over`. The first app it came over is kept: that is
  /// where the user was.
  private func noteForegroundTook(agent: String, brought: Int32, over: Int32?, since start: Date) {
    foregroundLock.withLock {
      noteRaise(by: agent) { h in
        if !h.took { h.back = over; h.tookAt = start }
        // The act that raised this says `took_focus`, which covers a front the hold took over from a watch.
        h.took = true; h.brought = brought; h.inherited = false
      }
    }
  }

  /// Notes a raise wherever the front of `agent` is kept: in its holds, and in the front that a hold left to its
  /// acts as it ended (foregroundHandback). Called under foregroundLock.
  private func noteRaise(by agent: String, _ note: (inout ForegroundHold) -> Void) {
    for (id, var h) in foregroundHolds where h.agent.id == agent { note(&h); foregroundHolds[id] = h }
    if var left = leftFronts[agent] { note(&left); leftFronts[agent] = left }
  }

  /// Refuses where no foreground lease of `agent` stands at this moment, in the words of the lease check that an
  /// event in front is sent under.
  private func askForHold(of agent: String) throws {
    let at = now()
    guard leases.armed else { throw ScreenError(.stopped, "Screen control is stopped. The user can re-arm it") }
    guard let held = leases.foregroundLease, held.agent.id == agent, held.expires > at else {
      throw ScreenError(.notLeased, "foreground input needs the foreground lease")
    }
  }

  /// An act of `agent` is about to ask a window forward. Counted before it asks for the foreground hold the last
  /// time, so that of the act's question and the end of the hold, whichever comes second knows of the other.
  private func raiseBegan(_ agent: String) { foregroundLock.withLock { raising[agent, default: 0] += 1 } }

  /// An act of `agent` is done bringing its window forward, come or not. The last such act answers for a front
  /// that a hold left to them as it ended (foregroundHandback). A hold of the agent's that began meanwhile takes
  /// it over, and hands back as it ends. With none, the act hands it back by the rules of a hold's end. Answers
  /// what became of the front, for the act's own answer, or nil where there is nothing to say. After a stop
  /// nothing is brought forward and nothing is said of the front, as at the end of a hold.
  private func raiseEnded(_ agent: String) -> ForegroundHandback? {
    let left = foregroundLock.withLock { () -> ForegroundHold? in
      let others = (raising[agent] ?? 1) - 1
      raising[agent] = others > 0 ? others : nil
      guard others <= 0, let front = leftFronts.removeValue(forKey: agent) else { return nil }
      let standing = foregroundHolds.filter { $0.value.agent.id == agent }
      for (id, h) in standing { foregroundHolds[id] = h.after(front) }
      return standing.isEmpty ? front : nil
    }
    guard let left, leases.armed else { return nil }
    return giveBack(left)
  }

  /// A foreground act by `agent` raised `raised` over `over`, the key window of its app `pid`. That is the user's
  /// window when the app is where the user was: in front at the time (`front`), or the app this hold first came
  /// over. Then it is kept, to be made the key window again when the hold ends. The first such window is kept, and
  /// the window raised last. An app the hold itself brought forward over another keeps the order the agent left:
  /// putting a window back inside an app in the background would raise it over the app the user is in.
  private func noteKeyWindowTaken(agent: String, pid: Int32, raised: UInt32, over: UInt32, front: Int32?, since start: Date) {
    foregroundLock.withLock {
      noteRaise(by: agent) { h in
        guard (h.took ? h.back : front) == pid else { return }
        if h.keyBack?.pid == pid { h.keyBack?.raised = raised }
        else if h.keyBack == nil { h.keyBack = KeyBack(pid: pid, raised: raised, over: over, at: start) }
      }
    }
  }

  /// Makes `k.over` its app's key window again, as a hold ends. Only while the app is still in front with the window
  /// the agent raised (or a sheet of it) as its key window, and the user did nothing since that could have chosen
  /// another window. Restored when it is the key window afterwards. Where it is not, the note says why, for the
  /// caller: most often the window was left where the app or the user put it, which is no failure of the hand-back.
  private func keyWindowBack(_ k: KeyBack) -> ForegroundHandback {
    func left(_ why: String) -> ForegroundHandback { ForegroundHandback(restored: false, note: why) }
    guard platform.focusedPid() == k.pid else { return left("another app is in front now, so the key window was left as it is") }
    guard let key = platform.focusedWindow(pid: k.pid) else { return left("the app no longer says which window has the keyboard, so none was raised") }
    if key == k.over { return ForegroundHandback(restored: true) }
    guard key == k.raised || (platform.window(k.raised).map { platform.ownsFocusedWindow($0) } ?? false) else {
      return left("window \(key) has the keyboard now (the app opened it, or the user chose it), so it was left there")
    }
    guard leases.foregroundLease == nil else { return left("another foreground hold began, so the key window was left to it") }
    guard leases.switchInput(since: k.at, front: k.pid, target: k.pid) == .none else {
      return left("the user clicked, pressed a shortcut or swiped during the hold, so the key window was left as it is")
    }
    guard let over = platform.window(k.over), !over.minimized else {
      return left("the window that had the keyboard (window \(k.over)) is closed or minimized, so it was not raised")
    }
    _ = platform.raise(window: over)
    platform.pause(0.15)
    if platform.focusedWindow(pid: k.pid) == k.over { return ForegroundHandback(restored: true) }
    return left("window \(k.over) was raised and did not take the keyboard back")
  }

  /// Restore the previous app unless the user switched away or clicked into the agent's app, and then the window
  /// that was the key window there, when the agent raised another window of that app over it (keyWindowBack).
  /// Notify the user when a lease took the foreground or received explicit approval.
  @discardableResult
  public func foregroundEnded(_ l: Lease) -> Bool? { foregroundHandback(l).restored }

  /// `foregroundEnded` with its words: whether the front is as it was, and why wherever it is not. The app that was
  /// in front is left behind when the user chose where to be (another app, a click in the one the hold brought
  /// forward), which is no failure of the hand-back, and the note tells that from one that was tried and did not
  /// work. Where the app is back, the note is the key window's (keyWindowBack). The lease_clear reply carries both.
  ///
  /// A hold can end while an act of its agent is bringing a window forward: the act asked for the hold right
  /// before, and hears of its end only once the window has come. Handing back now would put the user's app in
  /// front first and let that window come over it, with no hold left to hand it back. So this hands nothing back
  /// and says nothing of the front. The front goes to the act (leftFronts), which notes its raise there and hands
  /// back as it leaves the raise, to where the user was when the hold first took the front (raiseEnded).
  public func foregroundHandback(_ l: Lease) -> ForegroundHandback {
    // Before anything else: a dropped or expired lease never leaves a button held down.
    if l.foreground { releasePointer(forLease: l.id) }
    // A hold that sent nothing in front still hands back what it took over from a watch as it began.
    if l.foreground { claimOwedFront(agent: l.agent.id) }
    guard l.foreground, let h = foregroundLock.withLock({ () -> ForegroundHold? in
      guard let h = foregroundHolds.removeValue(forKey: l.id) else { return nil }
      guard raising[h.agent.id] != nil else { return h }
      leftFronts[h.agent.id] = leftFronts[h.agent.id].map(h.after) ?? h
      return nil
    }) else { return ForegroundHandback() }
    return giveBack(h)
  }

  /// Gives back the front and the key window that `h` took, by the rules of a hold's end (foregroundHandback), and
  /// tells the user that it is over.
  private func giveBack(_ h: ForegroundHold) -> ForegroundHandback {
    guard h.took || h.keyBack != nil || h.approved else { return ForegroundHandback() }
    defer { platform.notifyForegroundDone(agent: h.agent, reason: h.reason) }
    guard h.took || h.keyBack != nil else { return ForegroundHandback() }
    func left(_ why: String) -> ForegroundHandback { ForegroundHandback(restored: false, note: why) }
    guard !platform.isLocked() else { return left("the screen is locked, so nothing was brought back to the front") }
    func keyBack() -> ForegroundHandback { h.keyBack.map(keyWindowBack) ?? ForegroundHandback(restored: true) }
    guard h.took else { return keyBack() }
    guard let back = h.back, let brought = h.brought else {
      return left("the app that was in front when the hold began is not known, so none was brought back")
    }
    guard let front = platform.focusedPid() else { return left("no app says it is in front, so the one that was there was not brought back") }
    if front == back { return keyBack() }
    guard front == brought else { return left("another app is in front now, so it was left there") }
    guard leases.foregroundLease == nil else { return left("another foreground hold began, so the front was left to it") }
    switch leases.switchInput(since: h.tookAt ?? .distantPast, front: back, target: brought) {
    case .none: break
    case .intoTarget: return left("the user clicked in the app during the hold, so it was left in front")
    case .could, .pending: return left("the user clicked, pressed a shortcut or swiped during the hold, so the app in front was left there")
    }
    _ = platform.activate(pid: back)
    platform.pause(0.15)
    return platform.focusedPid() == back ? keyBack() : left("the app that was in front was asked forward again and did not come")
  }

  // MARK: live pointer (pointer_step, pointer_release)

  /// One lease's live pointer: where it last was, which buttons it holds, and where the user's pointer was before.
  struct PointerSession {
    var window: WindowInfo
    var lastGlobalPoint: CGPoint
    var leftDown = false, rightDown = false
    let pointerBefore: CGPoint
    var broughtWindowId: UInt32?
    let startedAt: Date
    var checkedAt: Date
  }
  /// How often a live pointer re-queries the window server between button-downs, so 30 Hz motion stays off the
  /// window-server lock while an active SCStream is running. Button-downs and window changes always check immediately.
  public var pointerRefreshInterval: TimeInterval = 0.5
  /// The live pointers, and every change of one: a step's events with the buttons they leave, a release, the end
  /// of a lease. The stop key and the person's Stop on an agent take it on the main thread to let the buttons go
  /// (StopLock), so nothing under it waits for the main thread: a step gives it up to look at the front and to
  /// bring its window forward.
  private let pointerLock = StopLock(recursive: true)
  /// One step at a time, in the order they came, from its first look at its lease to its last event. It is held
  /// across the step's look at the front and its raise, which wait for the main thread, so it is the steps' own:
  /// no stop, no release and no end of a lease takes it.
  private let stepLock = NSLock()
  private var pointerSessions: [String: PointerSession] = [:]   // by lease id
  /// The menus of the menu bar that acts opened and that may still be up (OpenedMenus).
  let openedMenus = OpenedMenus<P.Element>()

  /// The buttons a lease's live pointer holds, for tests and status.
  public func heldButtons(forLease id: String) -> (left: Bool, right: Bool) {
    pointerLock.withLock { pointerSessions[id].map { ($0.leftDown, $0.rightDown) } ?? (false, false) }
  }

  /// One tick of a closed-loop drag under the foreground lease: the pointer goes to window-local (x, y) and the
  /// buttons take the states given, each change posted at once as the event it is (no glide, no pixel probe). User
  /// input releases any held buttons and stops the action with user_active.
  /// `lease` is the foreground lease's id, the key `pointer_release` and the lease ending use too. `scrollDY` scrolls
  /// like `act scroll`: positive toward the end of the content, in `scrollUnit` (lines by default).
  public func pointerStep(lease leaseID: String?, window id: UInt32, x: Double, y: Double, left: Bool, right: Bool, scrollDY: Int = 0, scrollUnit: ScrollUnit = .line) throws -> JSON {
    stepLock.lock(); defer { stepLock.unlock() }   // one step at a time, with what a refused one lets go
    // What became of the front, where the end of the step's hold left it to the step (bringForward).
    let d = Delivery()
    do { return try pointerStepChecked(lease: leaseID, window: id, x: x, y: y, left: left, right: right, scrollDY: scrollDY, scrollUnit: scrollUnit, d) }
    catch var e as ScreenError {
      // Any refusal that says the pointer may no longer be used (the user took over, the lease or window went, the Mac
      // locked or was stopped) lets go of what the lease holds: a refused step never leaves a button down.
      let ends: Set<ErrorCode> = [.userActive, .notLeased, .stopped, .locked, .noWindow, .minimized, .hiddenApp]
      if ends.contains(e.code), let leaseID { releasePointer(forLease: leaseID, warp: e.code != .userActive) }
      // A hold that ended as the step brought its window forward left the front to the step, which handed it back
      // as it left the raise. The refusal says what became of it, as an act's does.
      if let front = d.front {
        e.extra["took_focus"] = true
        e.extra["focus_restored"] = front.restored
        if let note = front.note { e.extra["focus_note"] = note }
      }
      throw e
    }
  }

  private func pointerStepChecked(lease leaseID: String?, window id: UInt32, x: Double, y: Double, left: Bool, right: Bool, scrollDY: Int, scrollUnit: ScrollUnit, _ d: Delivery) throws -> JSON {
    guard leases.armed else { throw ScreenError(.stopped, "Screen control is stopped. The user can re-arm it") }
    if platform.isLocked() { throw ScreenError(.locked, "the screen is locked or asleep") }
    let lease = try leases.check(lease: leaseID, window: id, foreground: true, now: now())
    guard lease.foreground else { throw ScreenError(.needsForeground, "pointer_step needs the foreground lease") }

    // Peek at the active session without holding pointerLock across a window-server lookup, so stop_key never waits.
    let stamp = now()
    let existing: PointerSession? = pointerLock.withLock {
      guard let s = pointerSessions[lease.id] else { return nil }
      if s.window.id != id { releasePointer(forLease: lease.id, warp: true); return nil }
      return s
    }
    let pressing = (left && !(existing?.leftDown ?? false)) || (right && !(existing?.rightDown ?? false))
    let needsRefresh = existing == nil || pressing || stamp.timeIntervalSince(existing!.checkedAt) >= pointerRefreshInterval
    let w: WindowInfo
    if needsRefresh {
      guard let fresh = platform.window(id) else { throw ScreenError(.noWindow, "window \(id) is gone") }
      if fresh.minimized { throw ScreenError(.minimized, "window \(id) is minimized; restore it first") }
      w = fresh
    } else {
      w = existing!.window
    }
    if platform.isHidden(bundle: w.bundle) { throw ScreenError(.hiddenApp, "\(w.app) is hidden from agents") }
    let global = WindowSpace.toGlobal(CGPoint(x: x, y: y), frame: w.frame)
    guard inWindow(global, w) else { throw ScreenError(.badRequest, "(\(x), \(y)) is outside window \(id)", retryable: false) }
    // A button that goes down or comes up, a scroll, and a move with a button held go to whatever is under the
    // point on screen: never to the Apple menu (holdPointerForAppleMenu). A move with no button presses nothing,
    // and is not looked up. The look asks the main thread which app's menu bar is on screen and then asks apps
    // what they have under the point, and a stop takes pointerLock on the main thread to let the buttons go. So
    // the look is made here, with that lock free: under it a stop would wait for an app, and where the look waits
    // for the main thread in its turn, the two would wait for each other for good. A refused step posts nothing
    // and brings nothing forward, so what the pointer holds stays held where it was.
    let held = existing.map { $0.leftDown || $0.rightDown } ?? false
    let looked: AppleMenu.PointerLeft? = held ? .held : (pressing || scrollDY != 0 ? .nothing : nil)
    if let looked {
      try holdPointerForAppleMenu(at: global, w, foreground: true, looked, sent: false)
      // An app can take its time over that answer: long enough for a stop, a lock or a takeover.
      _ = try leases.check(lease: lease.id, window: id, foreground: true, now: now())
      if platform.isLocked() { throw ScreenError(.locked, "the screen is locked or asleep") }
    }

    // The step's pointer, opened or found.
    let opened: PointerSession = try pointerLock.withLock {
      var s = pointerSessions[lease.id]
      if let old = s, old.window.id != id { releasePointer(forLease: lease.id, warp: true); s = nil }
      if let cur = s, leases.userInputSince(cur.startedAt, window: id, foreground: true) {
        releasePointer(forLease: lease.id, warp: false)
        throw ScreenError(.userActive, "The user started using the Mac. The pointer was released", retryable: true)
      }
      var session = s ?? PointerSession(window: w, lastGlobalPoint: global, pointerBefore: platform.pointer(), startedAt: stamp, checkedAt: stamp)
      session.window = w
      if needsRefresh { session.checkedAt = stamp }
      pointerSessions[lease.id] = session   // from here a failure still leaves the session to release
      return session
    }
    // The look at the front and the raise wait for the main thread, where the stop key and a Stop on an agent are
    // handled, and both take pointerLock there to let the buttons go. So the lock is free from here to the step's
    // events: a stop that comes now is done at once, and the step hears of it below. No button is down meanwhile:
    // a pointer that holds one has brought its window forward, and is not looked at.
    var tookFocus = false
    let shouldBringForward = opened.broughtWindowId != id || (needsRefresh && !opened.leftDown && !opened.rightDown && !isFront(w, keyboard: false))
    if shouldBringForward {
      tookFocus = try bringForward(w, keyboard: false, d, agent: lease.agent.id, since: stamp) || saysInherited(agent: lease.agent.id)
    }
    return try pointerLock.withLock {
      // A stop, a release or the end of the lease may have let the pointer go meanwhile. Only a step opens one, and
      // steps take turns (stepLock), so one that is still there is this step's. With none, nothing is sent and none
      // is opened again. The lease says why where a stop or its end did it. What is left is its caller's release.
      guard var session = pointerSessions[lease.id] else {
        _ = try leases.check(lease: lease.id, window: id, foreground: true, now: now())
        throw ScreenError(.failed, "the pointer was released while this step was under way; nothing was sent", retryable: true)
      }
      if shouldBringForward { session.broughtWindowId = id }
      let pressingNow = (left && !session.leftDown) || (right && !session.rightDown)
      if pressingNow, !w.systemChrome, let top = platform.topWindow(at: global), top.pid != w.pid {
        pointerSessions[lease.id] = session
        throw ScreenError(.failed, "\(top.app) is in front of that point; nothing was pressed", retryable: true)
      }
      // Raising an app or refreshing its geometry can take long enough for a stop, lock or takeover.
      if needsRefresh || shouldBringForward {
        _ = try leases.check(lease: lease.id, window: id, foreground: true, now: now())
        if platform.isLocked() { throw ScreenError(.locked, "the screen is locked or asleep") }
      }
      // What goes out now was looked up above, with the lock free, for what the pointer held then. A release or
      // another step that came during the look has changed that: a button the look knew as held was let go, and
      // this step would press it again where it is now. Then nothing is sent, and no look is made under the lock.
      let holding = session.leftDown || session.rightDown
      if holding || pressingNow || scrollDY != 0 {
        pointerSessions[lease.id] = session
        let sends: AppleMenu.PointerLeft = holding ? .held : .nothing
        guard looked == sends else {
          throw ScreenError(.failed, "what the pointer holds changed while this step was under way, so no pointer event was sent; send the step again", retryable: true)
        }
      }
      let local = { (g: CGPoint) in WindowSpace.toLocal(g, frame: w.frame) }
      func mouse(_ k: MouseKind, _ b: Button, _ state: Int) {
        platform.post(.mouse(k, b, global: global, local: local(global), clickState: state, flags: []), pid: w.pid, window: w, foreground: true)
      }
      var moved = false
      switch (session.leftDown, left) {
      case (false, true): mouse(.move, .left, 0); moved = true; mouse(.down, .left, 1)
      case (true, true): mouse(.drag, .left, 1); moved = true
      case (true, false): mouse(.up, .left, 1); moved = true
      case (false, false):
        if !session.rightDown && !right { mouse(.move, .left, 0); moved = true }
        else if session.rightDown && right { mouse(.drag, .right, 1); moved = true }
      }
      switch (session.rightDown, right) {
      case (false, true):
        if !moved { mouse(.move, .left, 0) }
        mouse(.down, .right, 1)
      case (true, false): mouse(.up, .right, 1)
      default: break
      }
      if scrollDY != 0 {
        // As act scroll: dy > 0 scrolls toward the end of the content, and the wheel's sign is the opposite. One event.
        platform.post(.scroll(dx: 0, dy: Int32(clamping: -scrollDY), unit: scrollUnit, global: global, local: local(global)), pid: w.pid, window: w, foreground: true)
      }
      session.leftDown = left; session.rightDown = right; session.lastGlobalPoint = global
      pointerSessions[lease.id] = session
      return ["took_focus": tookFocus, "left": left, "right": right]
    }
  }

  /// Lets go of whatever the lease's live pointer holds, where it last was, and puts the pointer back where the user
  /// left it unless they have moved it since. Safe at any time: with no session it does nothing.
  @discardableResult
  public func releasePointer(forLease id: String, warp: Bool = true) -> (left: Bool, right: Bool)? {
    pointerLock.withLock {
      guard let s = pointerSessions.removeValue(forKey: id) else { return nil }
      let p = s.lastGlobalPoint, local = WindowSpace.toLocal(p, frame: s.window.frame)
      if s.leftDown { platform.post(.mouse(.up, .left, global: p, local: local, clickState: 1, flags: []), pid: s.window.pid, window: s.window, foreground: true) }
      if s.rightDown { platform.post(.mouse(.up, .right, global: p, local: local, clickState: 1, flags: []), pid: s.window.pid, window: s.window, foreground: true) }
      if warp, !leases.userInputSince(s.startedAt, window: s.window.id, foreground: true) { platform.warp(s.pointerBefore) }
      return (s.leftDown, s.rightDown)
    }
  }

  /// Every live pointer lets go: the stop key, or the helper going away.
  public func releaseAllPointers() {
    for id in pointerLock.withLock({ Array(pointerSessions.keys) }) { releasePointer(forLease: id, warp: false) }
  }

  // MARK: late focus

  /// Arm before Launch Services starts the app. The caller cannot specify which app gets focus back.
  public func watchLaunch(bundle: String, token: String, agent: Agent) {
    guard leases.armed, leases.foregroundLease == nil, !platform.isLocked(), !platform.isHidden(bundle: bundle),
          let before = platform.focusedPid() else { return }
    watchFocus(.launch(bundle: bundle, token: token, agent: agent), before: before, start: now())
  }

  /// Arm a launch watch anew, right before the app is asked for what may bring it forward (a browser that is
  /// asked for a window). A launch watch runs for `lateFocusWatch` from when its call began, and is over by the
  /// time an app that had to be started, a slow one, or one whose turn came late is asked. What a watch under the
  /// same token has seen is settled first, so an app that is in front by now goes behind the one that had the
  /// front, and the watch then runs from here.
  public func rewatchLaunch(bundle: String, token: String, agent: Agent) {
    checkLaunch(token: token, cancel: false)
    checkLaunch(token: token, cancel: true)
    watchLaunch(bundle: bundle, token: token, agent: agent)
  }

  /// Sample before replying to open, even if the first async poll has not run yet.
  public func checkLaunch(token: String, cancel: Bool) {
    let id = watchLock.withLock {
      watches.values.first {
        if case .launch(_, let key, _) = $0.source { return key == token }
        return false
      }?.id
    }
    guard let id else { return }
    if cancel { watchLock.withLock { watches[id] = nil } }
    else { _ = checkWatch(id) }
  }

  /// How many looks a watch of `seconds` has.
  private func looks(_ seconds: TimeInterval) -> Int { max(1, Int((seconds / lateFocusPoll).rounded())) }

  private func watchFocus(_ source: FocusSource, before: Int32, start: Date, for seconds: TimeInterval? = nil, client: String? = nil,
                          hold: String? = nil) {
    let watch: FocusWatch = watchLock.withLock {
      watchSeq += 1
      var fw = FocusWatch(id: watchSeq, source: source, front: before, start: start, left: looks(seconds ?? lateFocusWatch))
      if fw.token != nil { fw.actsUntil = start.addingTimeInterval(frontActFor); fw.client = client }
      fw.hold = hold
      watches[fw.id] = fw
      return fw
    }
    spawn { [self] in
      while true {
        platform.pause(lateFocusPoll)
        // A watch that was read has its looks set again, so they are counted where the watch is kept.
        let left: Int? = watchLock.withLock {
          guard watches[watch.id] != nil else { return nil }
          watches[watch.id]!.left -= 1
          return watches[watch.id]!.left
        }
        guard let left else { return }
        if checkWatch(watch.id, last: left <= 0) { return }
        if left <= 0 { watchLock.withLock { watches[watch.id] = nil }; return }
      }
    }
  }

  /// Arm before an act that reaches the app of `window` past this helper: a page act over DevTools goes to the
  /// browser, which may come forward by its own doing (a dialog, a window it opens). The watch is for the process
  /// that owns the window, and for no other with the same bundle id: the person's own browser beside a scratch one
  /// is theirs. It looks as the act runs, hands the front back to where the person was, and is read before the
  /// act's reply (`readFront`). Nothing is armed for a window that is not there, or under a foreground lease: what
  /// comes forward under it is on purpose. `client` is the connection that asks: until the watch is read, it ends
  /// with that connection.
  public func watchFront(window id: UInt32, token: String, agent: Agent, client: String? = nil) {
    guard let w = platform.window(id), leases.armed, leases.foregroundLease == nil, !platform.isLocked(), !platform.isHidden(bundle: w.bundle),
          let before = platform.focusedPid() else { return }
    watchFocus(.front(pid: w.pid, bundle: w.bundle, token: token, agent: agent), before: before, start: now(), for: frontWatchLimit, client: client)
  }

  /// A client went away: the front watches it armed and had not read end with it. A client that is gone holds
  /// nothing from that moment, and nothing is brought forward for an act nobody is there to answer for. A watch
  /// that has been read keeps its `lateFocusWatch`, as the watch after an act of the helper's own does: its act has
  /// replied, and a command that closes its connection with its reply is still handed back what comes forward
  /// right after it.
  public func endWatches(client: String) {
    watchLock.withLock {
      for (id, w) in watches where w.client == client && !w.read { watches[id] = nil }
    }
  }

  /// The client of a front watch says that its act is still running: the watch hands back for `frontActFor` from
  /// now. A watch that has been read is past that: it has `lateFocusWatch` from its read, which is its client's
  /// last word on the act.
  public func renewFront(token: String) {
    let until = now().addingTimeInterval(frontActFor)
    watchLock.withLock {
      for (id, w) in watches where w.token == token && !w.read { watches[id]?.actsUntil = until }
    }
  }

  /// What a front watch has found, for the reply of the act it was armed for: `took_focus` with `focus_restored`
  /// when the app came forward and the person did not click it themselves, else nothing. A front that was left as
  /// it is says why beside the false (`focus_note`, `FrontLeft`). One look is taken now, so an act that ends before
  /// the first poll is still judged. The watch then goes on for `lateFocusWatch`, as the watch after an act of the
  /// helper's own does: an app can come forward a second after the input that made it. What it finds then is the
  /// `took_focus` event with this token.
  ///
  /// `byAct`: the act itself says that it brought its app forward (a dialog it raised, a window it opened, a
  /// bring-to-front it sent). The person's click or key just before does not hold the hand-back then, at this look
  /// or for what a look no longer ago than `lateFocusWatch` left in front on that account.
  public func readFront(token: String, byAct: Bool = false) -> JSON {
    let id = watchLock.withLock {
      watches.values.first {
        if case .front(_, _, let key, _) = $0.source { return key == token }
        return false
      }?.id
    }
    // The read is its client's word as well: the act ran until now. From here the watch has `lateFocusWatch`.
    let until = now().addingTimeInterval(lateFocusWatch)
    if let id { watchLock.withLock { watches[id]?.actsUntil = until } }
    if let id, !checkWatch(id, byAct: byAct) {
      watchLock.withLock { watches[id]?.left = looks(lateFocusWatch); watches[id]?.read = true }
    }
    guard var found = watchLock.withLock({ frontOutcomes.removeValue(forKey: token) }) else { return [:] }
    // What an earlier look left in front for the person's click or key goes back on the act's word only while that
    // look is as near as an act's own input is given to bring its app forward. A watch can be read two minutes
    // after it left an app in front, and the person may have been working in it since. Nor after a click of theirs
    // in that app, or a switch of their own, since the look: they are there by their own doing now.
    if byAct, let owed = found.owed, !noHandbacks, platform.focusedPid() == owed.brought,
       now().timeIntervalSince(owed.at) <= lateFocusWatch,
       personsInput(since: owed.at, back: owed.back, brought: owed.brought, byAct: true) == .none {
      found = FrontOutcome(restored: handBack(to: owed.back))
    }
    var reply: JSON = ["took_focus": true, "focus_restored": found.restored]
    if !found.restored, let left = found.left { reply["focus_note"] = left.note }
    return reply
  }

  /// Nothing is brought forward after a stop, under a locked screen or under a foreground lease.
  private var noHandbacks: Bool { !leases.armed || leases.foregroundLease != nil || platform.isLocked() }

  /// What the person's own input says about `brought` being in front where `back` was, for an act that began at
  /// `start`. One judgment for every hand-back. A click in the app that came forward, or in the act's `window`, is
  /// theirs for certain. A shortcut, a swipe or a click outside the app they were in may have switched apps. A
  /// click in the app they were in, or Return or Enter, may have opened what came forward: a link, a button
  /// that opens a page, a file, a launcher's result. That counts for as long as an act's own input is given to
  /// bring its app forward (`lateFocusWatch`), counted back from now, and not when the act itself says that it
  /// brought the app forward, or is one of the helper's own or a launch, which do (`byAct`).
  func personsInput(since start: Date, back: Int32, brought: Int32, window: UInt32? = nil, byAct: Bool = false) -> PersonsInput {
    if let window, leases.userClickedSince(start, window: window) { return .theirs }
    switch leases.switchInput(since: start, front: back, target: brought) {
    case .pending: return .pending
    case .intoTarget: return .theirs
    case .could: return .switched
    case .none: break
    }
    return !byAct && leases.openedSince(now().addingTimeInterval(-lateFocusWatch), front: back) ? .opened : .none
  }

  /// Puts `back` in front again and says whether it got there: looked at after 0.15 s, as every hand-back is, and
  /// then at each poll until `handbackWait` has passed. An app can take longer than one look to come forward.
  private func handBack(to back: Int32) -> Bool {
    _ = platform.activate(pid: back)
    platform.pause(0.15)
    var waited = 0.15
    while platform.focusedPid() != back {
      guard waited + lateFocusPoll <= handbackWait else { return false }
      platform.pause(lateFocusPoll)
      waited += lateFocusPoll
    }
    return true
  }

  /// What the acts of `agent` still owe the person as a foreground hold of that agent begins: a hand-back for each
  /// watch that is armed for it, for as long as that watch had left, and one for an app its last act left in front
  /// without being able to hand back. Under `watchLock`.
  private func owedHandbacks(of agent: String) -> [Owed] {
    let t = now()
    var owed = owedBy(watches.values.filter { $0.source.agent.id == agent }, at: t)
    // What a look tried to hand back and could not was judged at that look. The app has been in front since: a
    // click or a key of the person's after that did not open it, and only a switch of theirs leaves it.
    if let u = unrestored[agent] {
      owed.append(Owed(back: u.back, since: u.at, until: u.at.addingTimeInterval(unrestoredFor), window: nil, matches: { $0 == u.brought }))
    }
    return owed
  }

  /// What the watches `fws` owe at `t` to the hold that ends them, the earliest first: each a hand-back to the app
  /// that was in front at its latest look, should its app be in front within the time the watch had left.
  private func owedBy(_ fws: [FocusWatch], at t: Date) -> [Owed] {
    fws.sorted { $0.start < $1.start }.map { fw -> Owed in
      var window: UInt32?
      if case .action(let w, _, _) = fw.source { window = w.id }
      // A front watch hands back for as long as its act runs by its client's word, and no longer than its looks.
      let looksEnd = t.addingTimeInterval(Double(fw.left) * lateFocusPoll)
      return Owed(back: fw.front, since: fw.start, until: fw.actsUntil.map { min($0, looksEnd) } ?? looksEnd, window: window,
                  front: fw.token != nil, matches: { [platform] in fw.matches($0, platform: platform) })
    }
  }

  /// A window is about to be asked forward on purpose under the foreground hold, by an act in front or a step of
  /// the live pointer. The watches that went on under that hold (handsBackUnderItsHold) end: what comes forward
  /// next is that act's own doing, and such a watch would put it behind again. What they still owed goes to the
  /// hold, as with the watches that a hold ends as it begins (setForegroundLease): the hold looks at the front
  /// as the window is asked forward (claimOwedFront) and as it ends, and hands back there.
  private func holdTakesOverItsWatches() {
    guard let hold = leases.foregroundLease?.id else { return }
    let left = watchLock.withLock { () -> [Owed] in
      let under = watches.values.filter { $0.hold == hold }
      // Most often there is none: then nothing is changed, and the clock is not read.
      guard !under.isEmpty else { return [] }
      for fw in under { watches[fw.id] = nil }
      return owedBy(under, at: now())
    }
    guard !left.isEmpty else { return }
    foregroundLock.withLock { if var h = foregroundHolds[hold] { h.owed += left; foregroundHolds[hold] = h } }
  }

  /// A foreground hold of `agent` that has not taken the front looks at it: when an app is in front that one of the
  /// hand-backs it took over is owed for, in that watch's time, and nothing the person did explains it, the hold
  /// has taken the front from where the person was, as if its own raise had. It hands back there when it ends, and
  /// the next act in front under it says `took_focus`. The person's own doing is left alone, as a watch leaves it.
  private func claimOwedFront(agent: String) {
    let open = foregroundLock.withLock { foregroundHolds.filter { $0.value.agent.id == agent && !$0.value.took && !$0.value.owed.isEmpty }.mapValues(\.owed) }
    guard !open.isEmpty, let f = platform.focusedPid() else { return }
    let t = now()
    for (id, owed) in open {
      // The judgment a watch makes (`checkWatch`): nothing of the person's explains it. A page act's rule (the
      // two seconds before the look, and their click or key just before as a reason) holds where every hand-back
      // owed for this app is a page act's, and not beside one of an act of the helper's own or of a launch. It
      // goes back where the watch would have put it: to the app that was in front at its latest look.
      let due = owed.filter { $0.back != f && $0.until >= t && $0.matches(f) }
      guard let o = due.first else { continue }
      let pages = due.allSatisfy(\.front)
      guard personsInput(since: pages ? t.addingTimeInterval(-lateFocusWatch) : o.since, back: o.back, brought: f, window: o.window, byAct: !pages) == .none else { continue }
      foregroundLock.withLock {
        guard var h = foregroundHolds[id], !h.took else { return }
        h.took = true; h.back = o.back; h.brought = f; h.tookAt = o.since; h.inherited = true
        foregroundHolds[id] = h
      }
    }
  }

  /// Whether a hold of `agent` took a hand-back over from a watch (claimOwedFront) and no act has said so yet. True
  /// once: the first act in front under the hold says `took_focus`, as the act whose raise takes the front does. An
  /// act that raises an app itself says it by that raise (noteForegroundTook).
  private func saysInherited(agent: String) -> Bool {
    foregroundLock.withLock {
      for (id, var h) in foregroundHolds where h.agent.id == agent && h.inherited {
        h.inherited = false
        foregroundHolds[id] = h
        return true
      }
      return false
    }
  }

  /// Report activation to the agent, and hand the front back to the app that was in front at the look just before,
  /// unless something says that it is not the act's doing (`FrontLeft`): the person's own click, shortcut, gesture,
  /// Return or Enter, or an app that came forward after its act's time. Plain typing cannot switch apps and
  /// should stay in the previous app.
  /// On the last check, an unresolved click counts as a possible user switch. `byAct`: see `readFront`.
  private func checkWatch(_ id: Int, last: Bool = false, byAct: Bool = false) -> Bool {
    watchLock.withLock {
      guard let fw = watches[id] else { return true }
      if foregroundActs > 0 { watches[id] = nil; return true }
      if noHandbacks, !handsBackUnderItsHold(fw) {
        // Nothing is brought forward now. A front watch whose app is in front all the same says in its act's reply
        // that the front was taken and not given back. Not under a hold of its own agent, which has taken the
        // hand-back over (`claimOwedFront`).
        if fw.token != nil, leases.foregroundLease?.agent.id != fw.source.agent.id,
           let f = platform.focusedPid(), fw.matches(f, platform: platform) {
          keepOutcome(FrontOutcome(restored: false, left: .held), for: watches.values.filter { $0.matches(f, platform: platform) })
        }
        watches[id] = nil
        return true
      }
      guard let f = platform.focusedPid() else { return false }
      // Another app in front (the person's, or another watched action's app) is not a reason to stop: if this
      // action's app comes forward later, the front goes back to the app that was in front just before.
      guard fw.matches(f, platform: platform) else {
        // Another watched action's app is that watch's to judge, and says nothing of where the person is. Any
        // other app is followed whatever brought it forward: input of the person's that the helper saw, a key it
        // does not count, or the app itself, as a password prompt comes forward. The person's keys go there now.
        if f != fw.front, !watches.values.contains(where: { !$0.unknownOwner && $0.matches(f, platform: platform) }) {
          watches[id]?.front = f
          trace("focus watch \(id): pid \(f) is in front now, not \(fw.front)")
        }
        return false
      }
      // A known owner takes precedence over a concurrent point click of unknown ownership.
      let same = watches.values.filter { $0.matches(f, platform: platform) }
      if fw.unknownOwner, same.contains(where: { !$0.unknownOwner }) { return false }
      let back = fw.front
      // A front watch counts the person's input for as long back as an act's own input is given to bring its app
      // forward, whenever the watch was armed. A shortcut or a swipe from longer ago did not bring the app forward
      // now, however long the act has been running. One from just before the watch was armed may have: the person
      // who switches to the browser as an act begins is there by their own doing, and each act arms a new watch.
      var since = same.map(\.start).min() ?? fw.start
      let pages = same.allSatisfy { $0.token != nil }
      if pages { since = now().addingTimeInterval(-lateFocusWatch) }
      // The person's click in their own app, Return or Enter just before leaves the front only for a page act's
      // watch: a browser the person uses too comes forward for what they open. After an act of the helper's own,
      // or a launch, the app in front is that act's doing, and the front goes back (`restoreFocus`).
      var doing = personsInput(since: since, back: back, brought: f, byAct: byAct || !pages)
      if doing == .pending { if !last { return false }; doing = .switched }
      // Watches for the same app end together; the latest action is named, since nothing tells them apart.
      let named = same.filter { $0.unknownOwner == fw.unknownOwner }.max { $0.id < $1.id } ?? fw
      for w in same { watches[w.id] = nil }
      if back == f || doing == .theirs { return true }
      if case .action(let w, _, _) = named.source, leases.userClickedSince(named.start, window: w.id) { return true }
      // Why the front is left as it is, when it is. The person's own input first. Then an app that came forward
      // after the time of every act it is watched for.
      let t = now()
      var why: FrontLeft? = doing == .switched ? .switched : doing == .opened ? .opened : nil
      if why == nil, !same.contains(where: { $0.actsUntil.map { $0 >= t } ?? true }) { why = .late }
      // Every front watch for this app is answered together, whichever watch is named in the event.
      let fronts = same.filter { $0.token != nil }
      var restored = false
      var goesOn = false
      if why == nil {
        if fronts.isEmpty {
          _ = platform.activate(pid: back)
          platform.pause(0.15)
          restored = platform.focusedPid() == back
        } else {
          restored = handBack(to: back)
          // The act a front watch was armed for may still be running, and the app can come forward again: after a
          // hand-back that worked the watch goes on for the looks it has left.
          if restored { for w in fronts { watches[w.id] = w; if w.id == id { goesOn = true } } }
        }
        // Left in front: a foreground hold of the same agent that begins now takes the hand-back over.
        if !restored { for w in same { unrestored[w.source.agent.id] = (back, f, now()) } }
      }
      // A front that was taken and not given back is said in the act's reply, with the reason. Where the person's
      // click or key just before is the reason, where it would go back to is kept for the read (`byAct`).
      keepOutcome(FrontOutcome(restored: restored, left: why, owed: why == .opened ? (back: back, brought: f, at: t) : nil), for: fronts)
      var e: JSON = ["event": "took_focus", "late": true, "pid": Int(f), "restored": restored,
                     "after_ms": Int(now().timeIntervalSince(named.start) * 1000)]
      let identity: (app: String, bundle: String)?
      switch named.source {
      case .action(let w, _, let lease):
        identity = f == w.pid ? (w.app, w.bundle) : platform.appIdentity(pid: f)
        e["window"] = Int(w.id); e["lease"] = lease.id
        e["agent"] = lease.agent.id; e["name"] = lease.agent.name
      case .launch(_, let token, let agent):
        identity = platform.appIdentity(pid: f)
        e["launch"] = token; e["agent"] = agent.id; e["name"] = agent.name
      case .front(_, _, _, let agent):
        identity = platform.appIdentity(pid: f)
        e["agent"] = agent.id; e["name"] = agent.name
      }
      // Each front watch this answers, whichever watch is named: its client knows it by the token.
      let tokens = same.compactMap(\.token)
      if !tokens.isEmpty { e["watches"] = tokens }
      e["app"] = identity?.app ?? ""; e["bundle"] = identity?.bundle ?? ""
      if why == .switched || why == .opened { e["user_input"] = true }
      if let why { e["note"] = why.note }
      onLateFocus(e)
      return !goesOn
    }
  }

  /// Whether a watch goes on although a foreground hold stands: the hold is the one its act borrowed the front
  /// under, its caller's own (`FocusWatch.hold`), and the act handed its front back under it (`restoreFocus`).
  /// What the act brings forward late is handed back the same way, and told by the `took_focus` event. Not under
  /// a locked screen, and not once that hold has run out, has ended with another one standing, or is another
  /// agent's by now: then the watch ends as any watch does under a hold, and nothing hands the front back later.
  /// After a stop no hold stands, and nothing is brought forward (`noHandbacks`). The hold is asked for by
  /// itself and not through the act's window lease, which its caller may have given back since.
  private func handsBackUnderItsHold(_ fw: FocusWatch) -> Bool {
    guard let hold = fw.hold, !platform.isLocked(), let front = leases.foregroundLease else { return false }
    return front.id == hold && front.agent.id == fw.source.agent.id && front.expires > now()
  }

  /// Keeps what front watches found for the reads of their acts. Under `watchLock`. A watch that has been read
  /// tells by the event alone.
  private func keepOutcome(_ found: FrontOutcome, for watched: [FocusWatch]) {
    let unread = watched.filter { $0.token != nil && !$0.read }
    guard !unread.isEmpty else { return }
    if frontOutcomes.count >= 64 { frontOutcomes = [:] }   // tokens nobody came back to read
    for w in unread { frontOutcomes[w.token!] = found }
  }

  /// Ends every watch without a look: an agent took the foreground lease, so what comes forward next is on purpose
  /// (screen_open with foreground: true launches under it).
  public func endWatches() { watchLock.withLock { watches = [:] } }

  /// A new action takes over its own app's watch. A previous Menubar point click with
  /// no owner cannot be distinguished from this action, but other known owners stay watched.
  private func settleWatches(replacing pid: Int32?) {
    let active = watchLock.withLock { watches.values.sorted { $0.id < $1.id } }
    for watch in active {
      let replace = watch.unknownOwner || pid.map { watch.matches($0, platform: platform) } == true
      _ = checkWatch(watch.id, last: replace)
      if replace { watchLock.withLock { watches[watch.id] = nil } }
    }
  }

  /// The same for an act that says where its time went. A look here can hand the front back for an earlier act,
  /// which takes 0.15 s and up to `handbackWait`. That is the new act's time and none of its stages, so it is
  /// timed apart (`ActTiming.handingBack`). With no watch to look at, nothing is timed and the clock is not read.
  private func settleWatches(replacing pid: Int32?, timing: inout ActTiming) {
    guard watchLock.withLock({ !watches.isEmpty }) else { return }
    timing.handingBack { settleWatches(replacing: pid) }
  }

  // MARK: pieces

  private func resolveTarget(_ t: Target?, window w: WindowInfo, generation: Int?) throws -> (P.Element?, NodeInfo?, Set<UInt32>, UInt32?) {
    guard case let .ref(r)? = t else { return (nil, nil, [], nil) }
    return try liveWithWindows(r, window: w, generation: generation)
  }

  /// A ref's element, checked at the moment of acting: under a minute old, still alive, and still the role and label
  /// the agent read. A ref that fails is dropped, so it never presses whatever took its place.
  func live(_ r: String, window w: WindowInfo, generation: Int?) throws -> (P.Element, NodeInfo) {
    let (element, info, _, _) = try liveWithWindows(r, window: w, generation: generation)
    return (element, info)
  }

  private func liveWithWindows(_ r: String, window w: WindowInfo, generation: Int?) throws -> (P.Element, NodeInfo, Set<UInt32>, UInt32?) {
    let entry = try refs.entry(r, window: w.id, generation: generation)
    let info: NodeInfo
    switch platform.liveInfo(entry.element) {
    case .ok(let i):
      info = i
    case .denied:
      throw ScreenError(.noGrant, "The user must grant Clara Screen Accessibility access in System Settings", retryable: false)
    case .unresponsive:
      throw ScreenError(.timeout, "\(w.app) did not answer the accessibility check for \(r)", retryable: true)
    case .gone:
      refs.drop(r, window: w.id)
      throw ScreenError(.staleRef, "\(r) is no longer in the window; read it again")
    }
    // A closed window's orphaned elements can still answer with their old role and label: an element that says it
    // is in another window is not this ref. Follows vercel-labs/agent-desktop (Apache-2.0), tree/resolve/retained_window.rs.
    // System chrome's elements sit in no accessibility window of their own, so the check has nothing to say there.
    // A sheet's element answers to the sheet's own window and to the window it is attached to: either is this ref's.
    // A child-window dialog exposed in this window's own live AX tree (such as Chrome's JS alert/confirm/prompt)
    // also answers to this window while it stays attached, for accessibility actions only.
    let wids = w.systemChrome ? [] : platform.elementWindowIDs(entry.element)
    let attachedDialog: UInt32?
    if belongsToWindow(entry.element, windowIDs: wids, in: w, allowAttachedDialog: false) {
      attachedDialog = nil
    } else if platform.attachedDialogIn(entry.element, host: w) {
      attachedDialog = wids.sorted().first
    } else {
      refs.drop(r, window: w.id)
      throw ScreenError(.staleRef, "\(r) is no longer in window \(w.id); read it again")
    }
    var changed: [String] = []
    if let role = entry.role, role != info.role {
      changed.append("its role was \(AXTree.shortRole(role)) and is now \(AXTree.shortRole(info.role))")
    }
    if let label = entry.label, label != AXTree.displayLabel(info) {
      changed.append(info.secure ? "its name changed"
        : "its name was \"\(AXTree.clean(label, 40))\" and is now \"\(AXTree.clean(AXTree.displayLabel(info), 40))\"")
    }
    if !changed.isEmpty {
      refs.drop(r, window: w.id)
      throw ScreenError(.staleRef, "\(r) changed since it was read: \(changed.joined(separator: "; ")); read it again")
    }
    return (entry.element, info, wids, attachedDialog)
  }

  /// Whether `e` belongs to `w`: directly by window number, as an offscreen-backed sheet whose host is `w`, or (when
  /// `allowAttachedDialog` is true) as a child-window dialog currently attached inside `w`'s own live accessibility tree.
  func belongsToWindow(_ e: P.Element, windowIDs wids: Set<UInt32>, in w: WindowInfo, allowAttachedDialog: Bool = true) -> Bool {
    if w.systemChrome || wids.isEmpty || wids.contains(w.id) { return true }
    if platform.sheetHost(e) == w.id { return true }
    return allowAttachedDialog && platform.attachedDialogIn(e, host: w)
  }

  /// Refusal when a caller tries to send pointer or keyboard events addressed to host window `w` for a ref that
  /// lives in an attached child-window dialog (`dialogWindow`). Names the dialog window so the caller can act there.
  private func attachedDialogPointerRefusal(dialogWindow id: UInt32, host w: WindowInfo) -> ScreenError {
    if let dialog = platform.window(id) {
      let b = Blocker(window: dialog, modal: true)
      return ScreenError(.failed, "\(b.phrase) is a child dialog of window \(w.id) and events sent to window \(w.id) do not reach it; act in window \(id) instead",
                         retryable: false, extra: ["reason": "blocked", "blocked_by": b.json])
    }
    return ScreenError(.failed, "the target is in child dialog window \(id), not window \(w.id), so events sent to window \(w.id) do not reach it; act in window \(id) instead",
                       retryable: false, extra: ["reason": "blocked", "blocked_by": ["window": Int(id), "app": w.app, "bundle": w.bundle] as JSON])
  }

  /// Whether `info` is a non-password search field in a non-Safari app. Safari's address field has
  /// its own editing and confirmation behavior.
  private func isSearchField(_ info: NodeInfo, window: WindowInfo) -> Bool {
    !info.secure && !window.bundle.lowercased().hasPrefix("com.apple.safari")
      && (info.role == "AXSearchField" || (info.role == "AXTextField" && info.subrole == "AXSearchField"))
  }

  /// Refuses a click whose point is on a password field: nothing is clicked or typed there blind. The same point
  /// would be refused again, so it is not retryable: the field takes input when it is named by its ref.
  private func refuseSecure(_ infos: [NodeInfo]) throws {
    if infos.contains(where: \.secure) {
      throw ScreenError(.failed, "a password field is under that point; nothing was clicked. Name the field by its ref to act on it",
                        retryable: false, extra: ["reason": "secure_field"])
    }
  }

  /// Moves keyboard focus into a text field of a window that is not key, with a window-targeted click at its middle.
  /// Only a plain text field, and only when that field (not a button, link or send control over it) is what is under
  /// the point in this window. True when the click went.
  private func focusFieldByClick(_ a: ActRequest, _ w: WindowInfo, _ e: P.Element, _ info: NodeInfo, start: Date, foreground: Bool = false, _ d: Delivery) throws -> Bool {
    guard AXTree.textRoles.contains(info.role), !info.secure, let f = info.frame else { return false }
    guard belongsToWindow(e, windowIDs: platform.elementWindowIDs(e), in: w, allowAttachedDialog: false) else { return false }
    // The click goes with a focus write, and a browser on WebKit comes forward for that write to a field of its
    // page. From the background neither is sent, and the caller's refusal stands. Neither is sent where what the
    // write would do could not be read, and that refusal is one to send again.
    if !foreground {
      switch focusWriteTakesFront(e, in: w) {
      case .stays: break
      case .comes: return false
      case .unread: throw Self.focusHeld(.frontUnread, w, info)
      }
    }
    let p = WindowSpace.center(f)
    guard w.frame.contains(p) else { return false }
    // Nor at a field that is out of view, where the click would land on whatever is drawn in its place.
    guard outOfView(e, info, in: w) != true else { return false }
    let allUnder = platform.pickCandidates(pid: w.pid, at: p)
    guard !allUnder.contains(where: { ($0.window == nil || $0.window == w.id) && $0.info.secure }) else { return false }
    let under = allUnder.filter { $0.window == w.id }
    guard let hit = under.first, under.contains(where: { $0.element == e }),
          hit.element == e || !hit.info.actions.contains("AXPress")
    else { return false }
    d.left = true
    _ = platform.setFocused(e)
    var c = a; c.op = .click; c.button = .left; c.count = 1; c.mods = []
    try sendPointer(c, w, p, start: start, foreground: foreground, d)
    platform.pause(0.1)
    return true
  }

  // MARK: the click ladder in web content

  /// What a plain left click on a ref inside web content will try, read before anything is sent.
  private struct WebClick {
    /// What is pressed, focused and read for its state: the ref, or the pressable element just above it.
    let control: P.Element
    let info: NodeInfo
    /// The control is an element above the ref, such as the link around a text.
    let above: Bool
    /// The control is a place to type: focus is all a click does there.
    let caret: Bool
    /// The key that activates the control once it has keyboard focus, when its role has one.
    let key: UInt16?
    let rungs: [ClickLadder.Rung]
    /// The ref itself, as it was read when the click began: a pointer event goes to a place in its frame.
    let ref: NodeInfo
  }

  /// Whether the element is a field that text goes into (ClickLadder.isField).
  private func isField(_ e: P.Element, _ i: NodeInfo) -> Bool {
    ClickLadder.isField(role: i.role, subrole: i.subrole, listsSelection: platform.listsAttribute(e, "AXSelectedTextRange"))
  }

  /// Whether a field sits just inside the element, as in a combo box built around its text field.
  private func holdsField(_ e: P.Element, levels: Int = 2) -> Bool {
    guard levels > 0 else { return false }
    return platform.children(e).prefix(8).contains { child in
      guard let info = platform.info(child) else { return false }
      return isField(child, info) || holdsField(child, levels: levels - 1)
    }
  }

  /// Whether the element is a place to type (ClickLadder.takesCaret).
  func takesCaret(_ e: P.Element, _ i: NodeInfo) -> Bool {
    ClickLadder.takesCaret(role: i.role, subrole: i.subrole, listsSelection: platform.listsAttribute(e, "AXSelectedTextRange"),
                           holdsField: holdsField(e))
  }

  /// A role and a name for a reply: `link "Fare rules"`.
  static func named(_ i: NodeInfo) -> String {
    AXTree.shortRole(i.role) + (i.label.isEmpty ? "" : " \"\(AXTree.clean(i.label, 40))\"")
  }

  /// What a click sent to a point is aimed at: the first of what accessibility has under the point that is known
  /// to be this window's (system chrome's elements sit in no accessibility window). Nothing where another window
  /// of the app is over the point, or where accessibility has nothing there.
  static func underPoint(_ candidates: [(element: P.Element, info: NodeInfo, selectable: Bool, focusable: Bool, window: UInt32?)],
                         _ w: WindowInfo) -> NodeInfo? {
    candidates.first { $0.window == w.id || (w.systemChrome && $0.window == nil) }?.info
  }

  /// The same, as the element itself.
  static func elementUnderPoint(_ candidates: [(element: P.Element, info: NodeInfo, selectable: Bool, focusable: Bool, window: UInt32?)],
                                _ w: WindowInfo) -> P.Element? {
    candidates.first { $0.window == w.id || (w.systemChrome && $0.window == nil) }?.element
  }

  /// The ladder for this act, or nil when it is not a plain left click on a ref inside web content, which goes the
  /// way it always has. Under a guarded act policy saw the ref itself, so nothing above it is pressed in its place.
  private func webClick(_ a: ActRequest, _ element: P.Element?, _ info: NodeInfo?) throws -> WebClick? {
    guard let element, let info, a.op == .click || a.op == .press, a.button == .left, a.count == 1, a.mods.isEmpty,
          a.method != .foreground, a.method != .hid, platform.isInsideWebArea(element) else { return nil }
    let (control, controlInfo, above) = clickControl(a, element, info)
    let caret = takesCaret(control, controlInfo)
    let key = ClickLadder.activationKey(role: controlInfo.role, subrole: controlInfo.subrole, takesCaret: caret).flatMap { Keys.named[$0] }
    let rungs = ClickLadder.plan(.init(method: a.method, pressable: controlInfo.actions.contains("AXPress"), keyed: key != nil))
    guard !rungs.isEmpty else {
      throw ScreenError(.failed, "the element has no accessibility action for this click; method auto or event sends a pointer event",
                        retryable: false, extra: ["reason": "unsupported_action"])
    }
    return WebClick(control: control, info: controlInfo, above: above, caret: caret, key: key, rungs: rungs, ref: info)
  }

  /// What a click on a ref inside web content is a click on: the ref, or the pressable element just above it (the
  /// link around a text). Under a guarded act it is the ref itself, which is what policy saw.
  private func clickControl(_ a: ActRequest, _ element: P.Element, _ info: NodeInfo) -> (control: P.Element, info: NodeInfo, above: Bool) {
    guard !info.actions.contains("AXPress"), a.expectedFacts == nil else { return (element, info, false) }
    var chain: [(element: P.Element, info: NodeInfo)] = [], current = element
    while chain.count < ClickLadder.ancestorLevels, let parent = platform.parent(current), let node = platform.info(parent) {
      chain.append((parent, node)); current = parent
      if ClickLadder.pageRoles.contains(node.role) { break }
    }
    guard let i = ClickLadder.pressableAncestor(of: info.frame, above: chain.map(\.info)) else { return (element, info, false) }
    return (chain[i].element, chain[i].info, true)
  }

  /// One of what accessibility has under a point.
  private typealias Candidate = (element: P.Element, info: NodeInfo, selectable: Bool, focusable: Bool, window: UInt32?)

  /// What accessibility has under a point in this window, or in no window that could be read.
  private func under(_ point: CGPoint, _ w: WindowInfo) -> [Candidate] {
    platform.pickCandidates(pid: w.pid, at: point).filter { $0.window == nil || $0.window == w.id }
  }

  /// Whether an element sits in a window's toolbar, at most six levels down.
  private func isInToolbar(_ element: P.Element) -> Bool {
    var above = platform.parent(element)
    for _ in 0..<6 {
      guard let e = above, let role = platform.box(e)?.role, role != "AXWindow" else { return false }
      if role == "AXToolbar" { return true }
      above = platform.parent(e)
    }
    return false
  }

  /// What a pointer click at the middle of a ref inside web content would land on in the ref's place: the first of
  /// what is under that point, when neither the ref nor its control is among it and it is no part of the control.
  /// Nil when the click would reach the ref: what is inside the ref, however deep, is the ref.
  private func whatCovers(_ element: P.Element, control: P.Element, among under: [Candidate]) -> Candidate? {
    guard let hit = under.first, !under.contains(where: { $0.element == element || $0.element == control }),
          !isInside(hit.element, control, levels: ClickLadder.depth) else { return nil }
    return hit
  }

  /// The refusal of a click on a ref that has something else over its middle: a pointer click there would go to
  /// that, as a window event or with the real pointer. It names what is there, with a ref to click it on purpose
  /// where it is known to be in this window. A password field is not named: the reason is the one any click that
  /// would land on one gets. `after` is what was delivered before and changed nothing, when anything was.
  private func covered(_ cover: Candidate?, _ name: String, _ w: WindowInfo, _ extra: JSON = [:], after delivered: String? = nil)
    -> (text: String, extra: JSON) {
    var extra = extra
    extra["reason"] = "covered"
    var over = "another element"
    var instead = "Click that instead if it is what you mean, or scroll \(name) clear of it"
    if let cover, cover.info.secure {
      extra["reason"] = "secure_field"
      over = "a password field"
      instead = "Name the field by its ref to act on it, or scroll \(name) clear of it"
    } else if let cover {
      over = Self.named(cover.info)
      var named: JSON = ["role": AXTree.shortRole(cover.info.role), "label": AXTree.displayLabel(cover.info)]
      // A ref for what is there, so that it can be clicked on purpose. Only for an element known to be in
      // this window.
      if cover.window == w.id {
        let ref = refs.ref(for: cover.element, window: w.id, info: cover.info)
        named["ref"] = ref
        over += " (\(ref))"
      }
      extra["cover"] = named
    }
    guard let delivered else {
      return ("\(over) is over the middle of \(name), so a click there would go to it; nothing was clicked. \(instead)", extra)
    }
    return ("\(delivered) \(over) is over the middle of \(name), so a pointer click there would go to it, in the background or in front: none was sent. Read the window first. \(instead)", extra)
  }

  /// Keep the original web control and pointer location across activation. Repeat the hit test
  /// even if the page has since removed the original element from its accessibility tree.
  private func coverCheck(_ a: ActRequest, _ w: WindowInfo, _ element: P.Element?, _ info: NodeInfo?, at point: CGPoint?) -> (() throws -> Void)? {
    guard a.op == .click || a.op == .press, let element, let info, let point, inWindow(point, w),
          platform.isInsideWebArea(element) else { return nil }
    let control = clickControl(a, element, info)
    return { [self] in
      guard let over = whatCovers(element, control: control.control, among: under(point, w)) else { return }
      let said = covered(over, Self.named(control.info), w)
      throw ScreenError(.failed, said.text, retryable: false, extra: said.extra)
    }
  }

  /// The look before pointer events are sent to the middle of a ref inside web content, where no other way was tried
  /// before them: never onto a password field, and never onto something else that covers the ref, which is refused
  /// and named as the ladder's pointer event and a click with the real pointer are. Nothing is sent before it, so
  /// nothing was clicked. It does nothing for an act that is no click or press, for a ref outside web content, and
  /// for a point outside the window, which the send refuses itself.
  private func lookFirst(_ a: ActRequest, _ w: WindowInfo, _ element: P.Element?, _ info: NodeInfo?, at point: CGPoint?) throws {
    guard a.op == .click || a.op == .press, let element, let info, let point, inWindow(point, w),
          platform.isInsideWebArea(element) else { return }
    let there = under(point, w)
    try refuseSecure(there.map(\.info))
    let control = clickControl(a, element, info)
    guard let over = whatCovers(element, control: control.control, among: there) else { return }
    let said = covered(over, Self.named(control.info), w)
    throw ScreenError(.failed, said.text, retryable: false, extra: said.extra)
  }

  /// Whether `e` is `container` or sits inside it, at most `levels` up.
  private func isInside(_ e: P.Element, _ container: P.Element, levels: Int = 6) -> Bool {
    var current = e
    for _ in 0...levels {
      if current == container { return true }
      guard let parent = platform.parent(current) else { return false }
      current = parent
    }
    return false
  }

  /// Walks the ladder for one click and returns the rung that answered. Throws when none did. A rung that may have
  /// acted ends it as an uncertain press always has, so nothing is pressed twice. After a rung that was delivered a
  /// control that says it is closed (`watched`) is watched (ClickLadder.look), and another rung follows only when
  /// nothing at all was seen to change. A click that nothing could send says why, and one whose rungs changed
  /// nothing says exactly that. Every rung tried is named. `inFront` is whether the app was in front when the act
  /// began, and `front` hands the front back if the click took it and says what was taken: every refusal says so
  /// too. `beforePointer` starts the watch any pointer click gets, for a control that is not watched here. `moved`
  /// is told where the pointer event goes, right before it is sent: not the ref's middle where that is hidden. `above`
  /// is the windows above the app layer as they were before the first rung of a control that is watched.
  private func climb(_ c: WebClick, _ a: ActRequest, _ w: WindowInfo, ref element: P.Element, at point: CGPoint?,
                     watched saysClosed: Bool, start: Date, _ d: Delivery, inFront: Bool,
                     front: () -> (took: Bool, restored: Bool), beforePointer: () -> Void,
                     moved: (CGPoint?) throws -> Void) throws
    -> (rung: ClickLadder.Rung, seen: ClickLadder.Seen, outcome: ClickLadder.Outcome, above: Set<UInt32>?) {
    // What a watched control is compared against, read right before a rung is sent: its own state, the app's keyboard
    // focus, the app's windows on screen, the windows above the app layer and the picture of the window. This
    // watch is the only one that takes the picture for such a click.
    var around = point.map { WindowSpace.toLocal($0, frame: w.frame) } ?? CGPoint(x: w.frame.width / 2, y: w.frame.height / 2)
    /// Where a pointer event at the ref goes, and whether the ref is out of view (pointerAim). Asked only where
    /// one is about to be sent: most clicks end at a press.
    func aim() -> (point: CGPoint, away: Bool)? {
      guard let point else { return nil }
      guard let frame = c.ref.frame else { return (point, false) }
      return pointerAim(element, c.ref, frame: frame, in: w)
    }
    typealias Mark = (state: AXState?, focus: P.Element?, windows: Set<UInt32>, above: Set<UInt32>,
                      picture: (thumb: [UInt8], region: [UInt8])?)
    var firstAbove: Set<UInt32>?
    func mark() -> Mark? {
      guard saysClosed else { return nil }
      let above = platform.chromeWindows()
      if firstAbove == nil { firstAbove = above }
      return (platform.state(c.control), platform.focusedElement(pid: w.pid), platform.appWindows(pid: w.pid),
              above, platform.effectProbe(window: w, around: around))
    }
    func watch(_ was: Mark?) -> ClickLadder.Seen {
      guard let was else { return .unjudged }
      for i in 1...ClickLadder.looks {
        platform.pause(ClickLadder.lookGap)
        let now = platform.state(c.control)
        // Focus that appeared or went counts too: a read that failed looks the same, and what cannot be read is
        // not known to be the same.
        let focus = platform.focusedElement(pid: w.pid)
        // A window above the app layer that came or went is a menu of the app's for this window, or some other
        // panel or pop-up. The menu is only looked for once one did.
        var above: Basis?
        if StatusBar.changes(before: was.above, after: platform.chromeWindows()) != nil {
          above = platform.openMenu(window: w) != nil ? .menu : .chrome
        }
        let changed = ClickLadder.signs(state: Effect.ax(before: was.state, after: now, targeted: false) == .changed,
                                        focus: focus != was.focus, windows: platform.appWindows(pid: w.pid) != was.windows,
                                        above: above)
        // Focus on the control or inside it is the control taking the click, not yet what the page did with it.
        let onControl = changed == [.focus] && focus.map { isInside($0, c.control, levels: ClickLadder.depth) } == true
        var picture: Effect.Picture?
        if now?.expanded == false, changed.isEmpty || onControl, ClickLadder.takesPicture(look: i) {
          picture = was.picture.flatMap { old in
            platform.effectProbe(window: w, around: around).map { Effect.picture(before: old, after: $0, whole: true) }
          } ?? .unreadable
        }
        if let seen = ClickLadder.look(expanded: now?.expanded, changed: changed, onControl: onControl, picture: picture,
                                       last: i == ClickLadder.looks) { return seen }
      }
      return .unread
    }
    // A rung that was delivered, with the front handed back right after its watch if the rung took it.
    func ended(_ seen: ClickLadder.Seen) -> ClickLadder.RungResult {
      _ = front()
      return .delivered(seen)
    }
    // A rung given up after it wrote keyboard focus hands the front back too, if the write took it: the next rung
    // of this click is not sent with the app in front on the click's account.
    func givenUp(_ why: ClickLadder.Skip) -> ClickLadder.RungResult {
      _ = front()
      return .skipped(why)
    }
    func refusal(_ code: ErrorCode, _ text: String, retryable: Bool? = nil, _ extra: JSON) -> ScreenError {
      var extra = extra
      let taken = front()
      extra["took_focus"] = taken.took
      if taken.took { extra["focus_restored"] = taken.restored }
      return ScreenError(code, text, retryable: retryable, extra: extra)
    }
    var pressed = AXOutcome.ok
    var cover: Candidate?
    let outcome: ClickLadder.Outcome
    do {
      outcome = try ClickLadder.walk(c.rungs) { rung in
        // The user arriving between two rungs stops the ladder, like any other input.
        try checkCancelled(start, a, false)
        switch rung {
        case .press:
          let before = mark()
          d.left = true
          pressed = d.went(platform.perform(c.control, action: "AXPress", timeout: 2))
          switch pressed {
          case .ok: return ended(watch(before))
          case .unsupported: return .refused
          // Also a press that accessibility is not granted for: the check below names it.
          case .failed, .stillRunning: return .uncertain
          }
        case .focusKey:
          // The way that takes the keyboard runs only in front, or when the caller asked for it. An app that is
          // behind others, or was when the click began, gets no focus write and no key: the write can bring it
          // forward (a WebKit page answers it by activating its app), and the key would go wherever that app has
          // its keyboard. With borrow_focus the caller allows both for this click: the app may come forward for the
          // write, the key goes only once the keyboard is on the control, and the front is handed back as soon as
          // the way ends.
          guard let key = c.key, a.borrowFocus || (inFront && platform.focusedPid() == w.pid) else { return .skipped(.notInFront) }
          // Keys go to the app's key window. Checked before focusing, so a rung that cannot go moves nothing.
          guard (try? checkKeyWindow(w)) != nil else { return .skipped(.notKeyWindow) }
          // And they go wherever the app's keyboard is: not while its Apple menu is open or has it, which ends the
          // click before the focus is written (holdKeysForAppleMenu).
          try holdKeysForAppleMenu(w, foreground: false, combo: Keys.Combo(mods: [], keyCode: key, char: nil), d)
          // A press often leaves keyboard focus on the control already. Focus is written only when it is not there.
          // An app that does not answer where its keyboard focus is has not said that it is elsewhere, and not that
          // it is on the control: nothing is written on a look that failed, and the way is passed over.
          let held = focusAnswer(pid: w.pid)
          guard held != .unread else { return .skipped(.focusUnknown) }
          if held != .named(c.control) {
            d.left = true
            guard platform.setFocused(c.control) else { return givenUp(.focusRefused) }
            platform.pause(0.08)
            // Focus alone opens some controls: there the focus is what clicked, and it counts as sent.
            if saysClosed, platform.state(c.control)?.expanded == true { d.went(); return ended(.opened) }
            // The key goes to the control or nowhere: not to what held the focus before, and not to a part of the
            // control that holds it now. Focus that went to a third place is the page answering the write, and ends
            // the click like any other change.
            let focus = focusAnswer(pid: w.pid)
            guard focus == .named(c.control) else {
              // A look the app does not answer after the write is no answer of the page's, and it does not show that
              // the keyboard stayed where it was. The write may have been the click, as where it opens the control
              // or the page moves the focus on, so the key is not sent and no other way follows.
              if focus == .unread { d.went(); return .uncertain }
              var within = false
              if case .named(let now) = focus { within = isInside(now, c.control, levels: ClickLadder.depth) }
              if focus == held || within { return givenUp(.focusElsewhere) }
              d.went()   // the page answered the focus write: it is what this click did
              return ended(.changed([.focus]))
            }
          }
          guard !platform.isFocusedSecure(pid: w.pid) else { return givenUp(.secureFocus) }
          guard (try? checkKeyWindow(w)) != nil else { return givenUp(.notKeyWindow) }
          try checkCancelled(start, a, false)
          let before = mark()
          d.went()
          // A key that went down always comes up.
          for k in Keys.events(Keys.Combo(mods: [], keyCode: key, char: nil)) {
            platform.post(.key(k), pid: w.pid, window: w, foreground: false)
            platform.pause(0.001)
          }
          return ended(watch(before))
        case .pointer:
          guard let to = aim() else { return .skipped(.noPosition) }
          let point = to.point
          guard inWindow(point, w) else { return .skipped(.outsideWindow) }
          // The event lands on whatever is under the ref's middle in this window: never a password field, and never
          // something else that covers the ref. What is inside the ref, however deep, is the ref.
          let there = under(point, w)
          if there.contains(where: \.info.secure) { return .skipped(.secureField) }
          if let hit = whatCovers(element, control: c.control, among: there) {
            cover = hit
            return .skipped(.covered)
          }
          // Nor at a ref that is out of view: the event would land on whatever is drawn in its place. Asked after
          // the look, so that a click which names what is over the place keeps that answer, and this one is for
          // where accessibility has nothing else there.
          guard !to.away else { return .skipped(.offscreen) }
          // In a WebKit page whose window is not active/key, AppKit drops single non-Command left-clicks before
          // WebKit sees them (WKWebView.acceptsFirstMouse returns false). Under method auto, stop here instead of
          // posting a doomed event.
          if Self.gatedByFirstMouse(a, foreground: false), droppedByWebKitFirstMouse(element, in: w) {
            return .skipped(.firstMouse)
          }
          // From here the click is a pointer event, judged by what shows afterwards: by the watch below where the
          // control says it is closed, and as any pointer click is where it does not. Either watch looks around the
          // place the event goes to.
          try moved(point)
          around = WindowSpace.toLocal(point, frame: w.frame)
          let before = mark()
          if before == nil { beforePointer() }
          try sendPointer(a, w, point, start: start, foreground: false, d)
          return ended(watch(before))
        }
      }
    } catch let e as ScreenError {
      throw refusal(e.code, e.detail, retryable: e.retryable, e.extra)
    }

    var extra: JSON = outcome.tried.count > 1 ? ["tried": outcome.tried.map(\.json)] : [:]
    let name = Self.named(c.info)
    switch outcome.end {
    case .delivered(let rung, let seen):
      return (rung, seen, outcome, firstAbove)
    case .uncertain(.focusKey):
      // Keyboard focus was written for the key, and the app did not answer where its keyboard focus is after that.
      // What the write did is not known, so the click ends as a press that may have happened does: nothing more
      // was sent, and the caller reads the window first. Every way tried is named, this one as `uncertain`.
      extra["tried"] = outcome.tried.map(\.json)
      extra["reason"] = "delivery_unknown"
      let sent = outcome.tried.filter { $0.result.delivered == true }.map(\.rung.words)
      let before = sent.isEmpty ? "" : "\(sent.joined(separator: " and ")) \(sent.count == 1 ? "was" : "were") delivered to \(name) and nothing in the window changed. Then "
      throw refusal(.failed, "\(before)keyboard focus was written to \(name) for its key, and \(w.app) did not answer where its keyboard focus is after that, so the key was not sent and no other way was tried. What the focus write did is not known: read the window before sending more",
                    retryable: false, extra)
    case .uncertain:
      // The press failed or did not return: check() says which, and that it may have happened.
      var failure = ScreenError(.failed, "press may have happened; read the element before retrying", extra: ["reason": "delivery_unknown"])
      do { try check(pressed, "AXPress") } catch let e as ScreenError { failure = e }
      throw refusal(failure.code, failure.detail, retryable: failure.retryable, failure.extra)
    case .stillClosed:
      // Each rung that was delivered changed nothing that could be seen. The caller reads the window and decides.
      let sent = outcome.tried.filter { $0.result.delivered == true }.map(\.rung.words)
      let ways = sent.count == 1 ? "\(sent[0]) was delivered" : "\(sent.joined(separator: " and ")) were delivered"
      extra["tried"] = outcome.tried.map(\.json)
      let closed = "\(ways) to \(name) and nothing in the window changed: it still reads closed."
      // The way not tried is a click with the real pointer, which goes where a pointer event at the ref does
      // (aim). Where something else is over that point, no pointer click reaches the ref with the window in front
      // either, so the click ends here and names what is there instead of the foreground. Looked at now: the
      // pointer event may never have been reached, after two ways that were delivered.
      let to = a.method != .ax ? aim() : nil
      if let to, inWindow(to.point, w), let over = whatCovers(element, control: c.control, among: under(to.point, w)) {
        let said = covered(over, name, w, extra, after: closed)
        throw refusal(.failed, said.text, retryable: false, said.extra)
      }
      // Nor does one reach a ref that is out of view, which is asked after what is over the place. Input went out
      // before this refusal, so it has to end the click for every caller: one that goes on to another way of
      // clicking from a failure whose reason it does not know would click after a press that went. `bad_request`
      // is what this reason comes with where nothing was sent, and the code a caller ends at whatever the reason.
      // The reply says beside it that input went (`input_sent`), and the sentence begins with what was delivered.
      if let to, inWindow(to.point, w), to.away {
        extra["reason"] = "offscreen"
        throw refusal(.badRequest, Self.outOfViewWords(name, c.ref, after: closed), retryable: false, extra)
      }
      extra["reason"] = "still_closed"
      let what = "\(closed) Read the window before sending more"
      // Focus plus the control's key is a way not tried as well where it was left out because the app is not in
      // front: the front is what it needs, and a request can allow it there (borrow_focus). `tried` says
      // `not_in_front` for it. Method ax asked for no pointer click, and nothing has looked at what one would land
      // on, so the key is the one way named there.
      if outcome.tried.contains(where: { $0.rung == .focusKey && $0.result == .skipped(.notInFront) }) {
        let key = "focus plus its key, which was left out because \(w.app) was not in front"
        let notTried = a.method == .ax ? "the way not tried is \(key)" : "the ways not tried are a click with method foreground, and \(key)"
        throw refusal(.needsForeground, "\(what); \(notTried)", retryable: false, extra)
      }
      if a.method == .ax {
        // Focus plus the key is a way not tried as well where the app did not answer where its keyboard focus is:
        // it may answer the next time. `tried` says `focus_unknown` for it.
        if outcome.tried.contains(where: { $0.rung == .focusKey && $0.result == .skipped(.focusUnknown) }) {
          throw refusal(.failed, "\(what); the way not tried is focus plus its key, which was left out because \(w.app) did not answer where its keyboard focus is", retryable: false, extra)
        }
        throw refusal(.failed, "\(what); accessibility has no other way to click it", retryable: false, extra)
      }
      throw refusal(.needsForeground, "\(what); a click with method foreground is the way not tried", retryable: false, extra)
    case .nothingSent:
      // Nothing was sent that the app took, and the same call would end the same way, except where all that was
      // missing is the front (not_in_front). A run that stops short of the pointer event is one under method ax.
      let other = "; method auto or event sends a pointer event"
      switch outcome.tried.last?.result {
      case .refused?:
        // The app refused the press outright: check() says how.
        var failure = ScreenError(.failed, "press is not supported here")
        do { try check(pressed, "AXPress") } catch let e as ScreenError { failure = e }
        extra.merge(failure.extra) { _, theirs in theirs }
        if extra["reason"] == nil { extra["reason"] = "unsupported_action" }
        throw refusal(failure.code, failure.detail + other, retryable: false, extra)
      case .skipped(.outsideWindow)?:
        extra["reason"] = "outside_window"
        throw refusal(.badRequest, "target point is outside the window; scroll it into view first", retryable: false, extra)
      case .skipped(.offscreen)?:
        extra["reason"] = "offscreen"
        throw refusal(.badRequest, Self.outOfViewWords(name, c.ref), retryable: false, extra)
      case .skipped(.noPosition)?:
        extra["reason"] = "no_position"
        throw refusal(.badRequest, "no point for \(a.op.rawValue): \(name) has no place in the window", retryable: false, extra)
      case .skipped(.secureField)?:
        extra["reason"] = "secure_field"
        throw refusal(.failed, "a password field is under that point; nothing was clicked. Name the field by its ref to act on it", retryable: false, extra)
      case .skipped(.secureFocus)?:
        extra["reason"] = "secure_field"
        throw refusal(.failed, "keyboard focus is in a password field, so no key was sent; nothing was pressed", retryable: false, extra)
      case .skipped(.notInFront)?:
        // Only the key was left, and it was left out because the app is not in front. Nothing was sent that the app
        // took, and in front, or allowed to come forward, the same click sends the key.
        extra["reason"] = "not_in_front"
        let ways = outcome.tried.map { "\($0.rung.rawValue) \($0.result.word)" }.joined(separator: ", ")
        throw refusal(.needsForeground, "nothing pressed \(name) through accessibility (\(ways)): focus plus its key was left out because \(w.app) was not in front" + other,
                      retryable: true, extra)
      case .skipped(.focusUnknown)?:
        // Only the key was left, and it was left out because the app did not answer where its keyboard focus is.
        // Nothing was sent or written, and the app may answer the next time.
        extra["reason"] = "focus_unknown"
        let ways = outcome.tried.map { "\($0.rung.rawValue) \($0.result.word)" }.joined(separator: ", ")
        throw refusal(.failed, "nothing pressed \(name) through accessibility (\(ways)): focus plus its key was left out because \(w.app) did not answer where its keyboard focus is. It may be busy, so send the call again" + other,
                      retryable: true, extra)
      case .skipped(.covered)?:
        let said = covered(cover, name, w, extra)
        throw refusal(.failed, said.text, retryable: false, said.extra)
      case .skipped(.firstMouse)?:
        let e = Self.firstMouseRefusal(w, c.info, extra: extra)
        throw refusal(e.code, e.detail, retryable: e.retryable, e.extra)
      default:
        extra["reason"] = "unsupported_action"
        let ways = outcome.tried.map { "\($0.rung.rawValue) \($0.result.word)" }.joined(separator: ", ")
        throw refusal(.failed, "nothing pressed \(name) through accessibility (\(ways))" + other, retryable: false, extra)
      }
    }
  }

  /// The app's answer for its keyboard focus, for the way of a click that writes focus and sends a key. An app that
  /// gave no answer is asked once more and no further, as for a field that is typed into (settledFieldFocus): a
  /// read that times out takes seconds. What is still not answered then is `unread`, which is neither "nothing has
  /// the keyboard" nor "another element has it".
  private func focusAnswer(pid: Int32) -> FocusReading<P.Element> {
    let first = platform.focusReading(pid: pid)
    guard first == .unread else { return first }
    platform.pause(0.05)
    return platform.focusReading(pid: pid)
  }

  /// Gets the keyboard onto the text field a `type` names before any key goes, and notes in the reply how it got
  /// there. The app's own answer decides (FocusStep.next). A field it already names as its focus is typed into with
  /// nothing written, since Safari comes forward for a moment on every AXFocused write to a web field. Otherwise the
  /// field is focused through accessibility, and clicked at its middle when it refuses that or the app goes on
  /// naming another element (after that click the caret is put at the end of what the field holds, `caret_at_end`
  /// in the reply). An app that still names another element gets no keys, and neither does one that named
  /// another element and then names nothing. An app that does not answer where its focus is gets no key at any
  /// point: a read that failed is not an app with nothing focused. `focus_confirmed: false` in the reply means the
  /// app did not name the field (it said it has no focused element, or named only something the field is inside),
  /// so the keys went on the strength of the write or the click alone. The field's own AXFocused is not taken as
  /// that confirmation: an element can say it is focused without holding the keyboard (FieldFocus.judge).
  /// Anything else keeps the old rule (`confirmsFocus`): focus it, and fail if it refuses.
  private func focusForKeys(_ a: ActRequest, _ w: WindowInfo, _ e: P.Element, _ info: NodeInfo?, start: Date,
                            foreground: Bool, _ d: Delivery, _ extra: inout JSON) throws {
    guard Self.confirmsFocus(a, info), let info else {
      // In a page of a WebKit browser that is not in front the write would bring the browser forward (focusWrite).
      // An element the app already names has the keyboard, so nothing is written for it. For any other nothing is
      // sent. That holds for a page, a group or a row that has the keyboard on something inside it: the keys would
      // go to that, and nothing here asks what it is. It can be a password field.
      switch focusWrite(to: e, info, in: w, foreground: foreground) {
      case .there: return
      case .held(let why): throw Self.focusHeld(why, w, info)
      case .write:
        if !platform.setFocused(e) { throw Self.keyboardRefused(a, info) }
        return
      }
    }
    var wrote: Bool?
    var clicked = extra["focus_click"] != nil
    var watch = FieldWatch<P.Element>()
    var focus = fieldFocus(e, pid: w.pid, &watch)
    // An app that did not answer is asked again for a moment before anything is decided on it.
    if focus == .unread { focus = settledFieldFocus(e, pid: w.pid, &watch) }
    while true {
      switch FocusStep.next(focus, wrote: wrote, clicked: clicked, namedOther: watch.other != nil) {
      case .type:
        if focus != .onField {
          extra["focus_confirmed"] = false
          // An app that names nothing was not waited for: give the write a moment to land.
          if focus == .nothing, wrote == true, !clicked { platform.pause(0.05) }
        }
        // A page can turn a field into a password field as it takes the focus. It was named as a text field, and
        // text for a password field is never pasted, read back or named in a reply: no key goes on the strength of
        // the earlier read, and its value is not read for the caret below.
        // A field that does not answer then is not known to be no password field: a failed look is not a no.
        if wrote != nil || clicked {
          guard let focusedField = platform.state(e) else { throw Self.fieldUnread(clicked ? .clickedForKeys : .focusedForKeys) }
          if focusedField.secure { throw Self.becamePassword(written: false, clicked: clicked) }
        }
        // A click for focus leaves the caret where it landed, in the middle of what the field holds, and the text
        // would go in there. It is meant to follow what is there: the caret is put at the end, and the reply says
        // whether it could be. An empty field has no middle. A field whose value cannot be read has no end that can
        // be named, so nothing is written to its caret and the reply says that it was not moved.
        if clicked {
          // The click went, and the looks after it took their time. The caret is moved in a field the person may be
          // typing in by now: the stop and the lease, their own input and the lock are asked before it is.
          do {
            try checkCancelled(start, a, foreground)
            if platform.isLocked() { throw ScreenError(.locked, "the screen is locked or asleep") }
          } catch var held as ScreenError {
            held.extra["focus_click"] = true
            held.retryable = false
            throw held
          }
          switch platform.value(e) {
          case nil: extra["caret_at_end"] = false
          case let held? where !held.isEmpty: extra["caret_at_end"] = caretPutAtEnd(e)
          default: break
          }
        }
        // From here the keys go. What the app names while they do is looked at again every few characters and
        // after the last, with what the looks so far have learned about the field.
        d.look = { [self] in
          guard fieldFocus(e, pid: w.pid, &watch) == .elsewhere else { return nil }
          return watch.other.flatMap { platform.info($0) }.map(Self.called) ?? "another element"
        }
        return
      case .axFocus:
        // A field the app does not name gets the keyboard by a focus write, and a browser on WebKit answers that
        // write by coming to the front. From the background it is not written: nothing has been sent, and the
        // caller decides whether the window comes forward for it. It is not written either where what it would do
        // could not be read.
        // In a background WebKit window whose WKWebView is already the first responder, AppKit reports no focused
        // element (focus == .nothing) even for a focused web field, whereas native chrome (address bar, toolbar
        // buttons) reports .elsewhere and NSWindow reports .around. For a plain non-password text field there
        // without confirm, AXSelectedTextRange (caretToEnd) moves DOM focus without activating the browser.
        if !foreground {
          switch focusWriteTakesFront(e, in: w) {
          case .stays: break
          case .comes:
            if try focusWebKitFieldInBackground(a, w, e, info, focus: &focus, watch: &watch, start: start, &extra) {
              d.look = { [self] in
                guard fieldFocus(e, pid: w.pid, &watch) == .elsewhere else { return nil }
                return watch.other.flatMap { platform.info($0) }.map(Self.called) ?? "another element"
              }
              return
            }
            throw Self.focusHeld(.takesFront(inside: false), w, info)
          case .unread: throw Self.focusHeld(.frontUnread, w, info)
          }
        }
        // The looks before this write can wait on an app that is slow to answer: the stop is asked after them.
        try holdTheWrite(start, a, foreground, behind: nil)
        let took = platform.setFocused(e)
        wrote = took
        focus = took ? settledFieldFocus(e, pid: w.pid, &watch) : fieldFocus(e, pid: w.pid, &watch)
        if focus == .unread, !took { focus = settledFieldFocus(e, pid: w.pid, &watch) }
      case .click:
        guard try focusFieldByClick(a, w, e, info, start: start, foreground: foreground, d) else {
          if wrote == false { throw Self.focusRefused(info) }
          throw focusElsewhere(w, info, other: watch.other, foreground: foreground, clicked: clicked)
        }
        clicked = true
        extra["focus_click"] = true
        focus = settledFieldFocus(e, pid: w.pid, &watch)
      case .refuse:
        if focus == .unread { throw focusUnread(w, info, clicked: clicked) }
        throw focusElsewhere(w, info, other: watch.other, foreground: foreground, clicked: clicked)
      }
    }
  }

  /// The refusal for an element that would not take the keyboard by a focus write, where no click is tried for it:
  /// keys aimed at a ref, text typed at a row or a page, a password field. No key went, and the same call would be
  /// refused again. Keys sent with no target go to whatever has the keyboard, so the way on is a click on the
  /// element and then those. Text is never typed into a password field that way (secureFocus): its value is written.
  private static func keyboardRefused(_ a: ActRequest, _ info: NodeInfo?) -> ScreenError {
    let text = a.op == .type || a.keys.contains(where: Keys.isTextKey)
    let way = info?.secure == true && text ? "Use set_value, which needs no keyboard focus" : "Click it first: keys sent with no target then go to it"
    return ScreenError(.failed, "the element refused focus; no key was sent. \(way)", retryable: false, extra: ["reason": "focus_refused"])
  }

  /// Focuses a plain non-password text field inside a background WebKit page without writing AXFocused (which
  /// activates Safari). Safe only when the app reports no focused element (.nothing, meaning WKWebView holds first
  /// responder rather than an address bar, toolbar control, or NSWindow), the target window itself is the app's
  /// key window with no sheet over the field, and the act is not a confirmed submission. Returns true only when
  /// the field's own AXFocused reads true (already, or after caretToEnd) and app-level focus remains clear.
  private func focusWebKitFieldInBackground(_ a: ActRequest, _ w: WindowInfo, _ e: P.Element, _ info: NodeInfo,
                                            focus: inout FieldFocus, watch: inout FieldWatch<P.Element>,
                                            start: Date, _ extra: inout JSON) throws -> Bool {
    guard !a.confirm, !info.secure, ValueLadder.plainTextRoles.contains(info.role),
          focus == .nothing, watch.other == nil,
          platform.focusedWindow(pid: w.pid) == w.id, windowOver(e, in: w) == nil else {
      return false
    }
    guard let beforeState = platform.state(e) else { return false }
    if beforeState.secure { throw Self.becamePassword(written: false, clicked: extra["focus_click"] != nil) }
    if beforeState.focused != true {
      try holdTheWrite(start, a, false, behind: nil)
      guard platform.caretToEnd(e) else { return false }
      var state: AXState?
      for i in 0..<4 {
        if i > 0 { platform.pause(0.04) }
        guard let current = platform.state(e) else { throw Self.fieldUnread(.focusedForKeys) }
        if current.secure { throw Self.becamePassword(written: false, clicked: extra["focus_click"] != nil) }
        state = current
        if current.focused == true { break }
      }
      guard state?.focused == true else { return false }
      focus = fieldFocus(e, pid: w.pid, &watch)
      if focus == .unread { throw focusUnread(w, info, clicked: extra["focus_click"] != nil) }
      guard focus == .onField || (focus == .nothing && watch.other == nil) else { return false }
      guard platform.focusedWindow(pid: w.pid) == w.id, windowOver(e, in: w) == nil else { return false }
      try checkCancelled(start, a, false)
      if platform.isLocked() { throw ScreenError(.locked, "the screen is locked or asleep") }
    }
    if focus != .onField { extra["focus_confirmed"] = false }
    return true
  }

  /// Whether a keyboard focus written to `e` now would bring the window's app to the front (Platform.focusFront),
  /// which it cannot do for a window that is in front already: there is no front left to take.
  func focusWriteTakesFront(_ e: P.Element, in w: WindowInfo) -> FocusFront {
    if platform.focusedPid() == w.pid, platform.focusedWindow(pid: w.pid) == w.id { return .stays }
    return platform.focusFront(e)
  }

  /// Whether a click is a single left-click without Command under method auto, from the background. In a page of
  /// a WebKit browser that is not in front, AppKit refuses first mouse (WKWebView.acceptsFirstMouse returns false)
  /// and drops such clicks before WebKit sees them. Right-clicks, Command-clicks, multiple clicks, foreground
  /// clicks and explicit method event are unaffected.
  static func gatedByFirstMouse(_ a: ActRequest, foreground: Bool) -> Bool {
    !foreground && a.method == .auto && (a.op == .click || a.op == .press)
      && a.button == .left && a.count == 1 && !a.mods.contains(.cmd)
  }

  /// Whether a background single left-click on `e` in `w` would be dropped by WebKit's first-mouse check.
  /// True only when `w` is not the front app's key window and `e` is confirmed to be inside a WebKit page
  /// (FocusFront.comes). A failed read (FocusFront.unread) is never taken for a WebKit page, so a busy Chromium
  /// or AppKit app keeps its event.
  private func droppedByWebKitFirstMouse(_ e: P.Element?, in w: WindowInfo) -> Bool {
    guard let e else { return false }
    return focusWriteTakesFront(e, in: w) == .comes
  }

  /// Whether an Open panel takes no notice of a row that was just selected in it (openPanelIgnores), after up to
  /// half a second for its button to follow the selection.
  private func panelStillIgnores(_ e: P.Element) -> Bool {
    for _ in 0..<10 {
      if !platform.openPanelIgnores(e) { return false }
      platform.pause(0.05)
    }
    return platform.openPanelIgnores(e)
  }

  /// The refusal for a row that is selected in an Open panel which has not taken it. Selecting it again selects
  /// nothing twice, so the same call may be sent in front.
  static func panelUnfocused(_ w: WindowInfo, _ info: NodeInfo) -> ScreenError {
    ScreenError(.needsForeground,
                "\(called(info)) is selected, but the Open panel has not taken it: its button is still disabled, and \(w.app) can ignore a selection until the panel has been in front once. Retry with method foreground",
                retryable: true, extra: ["reason": "panel_unfocused"])
  }

  /// The refusal when a background single left-click in an inactive WebKit page would fall through to pointer
  /// events that WKWebView drops. Nothing was sent, and the same click works in front.
  static func firstMouseRefusal(_ w: WindowInfo, _ info: NodeInfo?, extra: JSON = [:]) -> ScreenError {
    var extra = extra
    extra["reason"] = "first_mouse"
    let target = info.map(Self.called) ?? "that target"
    return ScreenError(.needsForeground,
                       "\(w.app) drops background left-clicks in a web page before they reach \(target) (first mouse); nothing was clicked. Retry with method foreground",
                       retryable: true, extra: extra)
  }

  /// What an act does about a keyboard focus it is about to write. Every write of one asks here first, or asks
  /// focusWriteTakesFront itself where a ladder of its own has looked at the app's focus: the write for keys or
  /// text aimed at a ref, the one for a value or a text that is to be submitted, the one before the Return of a
  /// `confirm`, a `focus` by ref, and a click by point that accessibility answers by focusing a field.
  ///
  /// In a page of a WebKit browser that is not in front the write would bring the browser forward, so from the
  /// background it is not sent there. An element the app already names as its focus has the keyboard (`there`):
  /// nothing needs writing for it, whatever the write would have done. For any other the act stops (`held`). So
  /// it does where a read failed: the one for whether the write would bring the app forward, or the one for which
  /// element the app has its keyboard on. Neither is an answer, and nothing is written on a guess. Everywhere
  /// else, and for a call that asked for the window to come forward, the focus is written as ever (`write`).
  ///
  /// The app names an element as its focus when it names the element itself, or what the element owns, such as
  /// the active option of a combo box. For a text field an element inside it counts too: that is where its text is
  /// edited. For anything else it does not. A page, a group or a row with the keyboard somewhere inside it does
  /// not have the keyboard: keys sent on the strength of that would go to whatever is in there, a password field
  /// included, and not to the element that was named.
  func focusWrite(to e: P.Element, _ info: NodeInfo?, in w: WindowInfo, foreground: Bool) -> FocusWrite {
    if foreground { return .write }
    let front = focusWriteTakesFront(e, in: w)
    if front == .stays { return .write }
    var watch = FieldWatch<P.Element>()
    let focus = fieldFocus(e, pid: w.pid, &watch)
    let inside = watch.inside && info.map({ AXTree.textRoles.contains($0.role) }) != true
    if focus == .onField, !inside { return .there }
    if front == .unread { return .held(.frontUnread) }
    return .held(focus == .unread ? .focusUnread : .takesFront(inside: inside))
  }

  /// The refusal for a keyboard focus that was not written from the background (focusWrite) before anything of
  /// the act went. No click and no key was sent.
  ///
  /// `takesFront`: the element is in a page of a WebKit browser that is not in front and does not have the
  /// keyboard, and the write brings the browser forward. The same call is safe with the window in front, and the
  /// reason is the one a choose gives for the same write. Background left-clicks in a WebKit page are dropped by
  /// first mouse, so the way on is method foreground. Where the app names an element inside the one that was aimed
  /// at, the refusal says so, and never what that element is. Keys with no target go to it, with the looks such
  /// keys get.
  ///
  /// `frontUnread` and `focusUnread`: a read failed, and the write is not sent on a guess. The app may have been
  /// busy and the same call reads again, so it is one to send again (`front_unknown`, `focus_unknown`).
  ///
  /// `what` is what the focus was for, and the sentence says what else was held back with it. For a value or a
  /// text that is to be submitted that is the write itself: the field would submit it only from an editing session,
  /// so nothing is written to a field that has none. It never says that nothing was submitted, which are a host's
  /// words for a value that is written. For a `focus` by ref the focus is the whole act. For a click by point under
  /// method ax the focus is all that accessibility has for the field under the point.
  static func focusHeld(_ why: FocusHeld, _ w: WindowInfo, _ info: NodeInfo?, for what: FocusFor = .keys) -> ScreenError {
    let name = info.map(Self.called) ?? "the element"
    let comes = "a keyboard focus written to an element of this page from the background brings \(w.app) to the front"
    let because: String
    switch why {
    case .takesFront(let inside):
      because = "\(name) does not have the keyboard\(inside ? ": an element inside it has it" : ""), and \(comes), "
    case .frontUnread:
      because = "whether a keyboard focus written to \(name) from the background would bring \(w.app) to the front is not known (\(w.app) did not answer when the element was read), "
    case .focusUnread:
      because = "\(w.app) did not answer which element has its keyboard focus, so \(name) is not known to have it, and \(comes), "
    }
    let heldBack: String
    switch what {
    case .keys: heldBack = "so it was not written and no key was sent; "
    case .submission(let value):
      heldBack = "so it was not written and neither was \(value ? "the value" : "the text"), which is submitted only from a field that has the keyboard: nothing was sent; "
    case .focus: heldBack = "so it was not written and nothing was sent; "
    case .click: heldBack = "so the focus that a click by accessibility writes to it was not written and nothing was clicked; "
    }
    guard case .takesFront(let inside) = why else {
      let way = "\(w.app) may be busy, so send the call again, or retry with method foreground"
      return ScreenError(.failed, because + heldBack + way, retryable: true,
                         extra: ["reason": why == .frontUnread ? "front_unknown" : "focus_unknown"])
    }
    var way = "retry with method foreground"
    if case .keys = what, inside {
      way += ", which gives it the keyboard, or send this with no target: it then goes to what has the keyboard"
    }
    return ScreenError(.needsForeground, because + heldBack + way, retryable: true, extra: ["reason": "takes_front"])
  }

  /// The refusal for the Return of a `confirm` that was not sent, because the keyboard focus it needs was not
  /// written from the background (focusWrite). By then the value is written or the text has gone, so the refusal
  /// says what went and that the Return did not, and never that nothing was sent. `input_sent` beside it says the
  /// same.
  ///
  /// A value that accessibility wrote leaves the same value however often it is written, so that refusal is safe
  /// to send again, and it begins with the words a caller reads for a value that is written and not submitted. So
  /// does a Return that had no text before it. Text that went, and a value that went by keys, are not sent again
  /// on the strength of a flag: the refusal is not retryable, and the window is read first. Its reason is the one
  /// for a keyboard that moved midway where the field is known not to have the keyboard, and the one of the read
  /// that failed where that is not known.
  static func returnHeld(_ why: FocusHeld, _ w: WindowInfo, _ info: NodeInfo, value: Bool, sent: Bool, byKeys: Bool) -> ScreenError {
    let name = Self.called(info)
    let comes = "a keyboard focus written to an element of this page from the background brings \(w.app) to the front"
    // Nothing went that the same call would send a second time: a value that accessibility wrote, or nothing at all.
    let safe = !byKeys && (value || !sent)
    var known = false
    let cause: String, reason: String
    switch why {
    case .takesFront(let inside):
      known = true
      cause = "\(name) does not have the keyboard\(safe ? "" : " any more")\(inside ? ": an element inside it has it" : ""), and \(comes), so it was not written"
      reason = safe ? "takes_front" : "focus_changed"
    case .frontUnread:
      cause = "whether a keyboard focus written to \(name) from the background would bring \(w.app) to the front is not known (\(w.app) did not answer when the element was read), so it was not written"
      reason = "front_unknown"
    case .focusUnread:
      cause = "\(w.app) did not answer which element has its keyboard focus, so \(name) is not known to have it, and \(comes), so it was not written"
      reason = "focus_unknown"
    }
    if safe {
      let holds = value ? "the value is written, and the Return that submits it was not sent" : "no text was sent, and neither was the Return that submits what the field holds"
      let way = known ? "retry with method foreground"
                      : "\(w.app) may be busy, so send the call again, or retry with method foreground"
      return ScreenError(known ? .needsForeground : .failed, "nothing was submitted: \(holds). \(cause); \(way)",
                         retryable: true, extra: ["reason": reason])
    }
    let went = value ? "the value was sent by keys" : "the text was sent"
    let again = value ? "Once the field is seen to hold the value, the same call with method foreground sends no key for it and submits it"
      : "The same call would send the text a second time: a Return alone goes by keys at this ref with method foreground"
    return ScreenError(.failed, "\(went), and the Return that submits it was not: \(cause). Read the window before sending anything again. \(again)",
                       retryable: false, extra: ["reason": reason])
  }

  /// The keyboard for the Return of a `confirm` (ConfirmReturn.swift). A Return goes where the app has its
  /// keyboard, so before the key is sent:
  /// - A window that belongs to the target window has the keyboard, and the field is not in it (windowOver): no
  ///   key goes, and the refusal names that window.
  /// - The app names the field as its keyboard focus (keyboardIsOn): the Return goes, with nothing written.
  /// - It names anything else, or nothing: the focus is written to the field, where that is written from here
  ///   (focusWrite), and the app is asked again for up to 0.3 s. The Return goes once it names the field. The
  ///   field's own word for its focus is not asked.
  /// - It did not answer: it is asked once more, nothing is written on its silence, and no key goes.
  /// A refusal says what went before the Return (returnNotSent, returnHeld), and what was pressed or clicked to
  /// bring the focus to the field (`marks`), as a refused write does: after a click it is not one to send again
  /// unread.
  ///
  /// Answers what the reply says of the keyboard as the Return goes. `focused_at_confirm`: the app named the field
  /// itself, so a later look that finds it naming something else saw the keyboard leave. `option_at_confirm`: it
  /// named an option of a list the field owns in the field's place, which is where a combo box has its keyboard
  /// while a row of its open list is active. What a Return does there is the list's to say, so the reply does not
  /// read as a plain confirm. It names that option by role and label (`confirm_option`), as a reply names any
  /// element, and never for a password field. Neither: it named something inside the field.
  private func keyboardForReturn(_ a: ActRequest, _ w: WindowInfo, _ e: P.Element, _ info: NodeInfo, start: Date, foreground: Bool,
                                 _ d: Delivery, marks: JSON) throws -> JSON {
    let value = a.op == .setValue
    func marked(_ refusal: ScreenError) -> ScreenError {
      var refusal = refusal
      for key in ["focus_press", "focus_click"] where marks[key] != nil { refusal.extra[key] = true }
      if refusal.extra["focus_click"] != nil { refusal.retryable = false }
      return refusal
    }
    func refused(_ why: ReturnHeld) -> ScreenError {
      marked(Self.returnNotSent(why, w, info, value: value, sent: d.sent, byKeys: d.typed > 0 || d.combosSent > 0, foreground: foreground))
    }
    if let over = windowOver(e, in: w) { throw refused(.window(over)) }
    var watch = FieldWatch<P.Element>()
    var focus = fieldFocus(e, pid: w.pid, &watch)
    // An app that did not answer is asked once more and no further: a read that times out takes seconds.
    if focus == .unread { platform.pause(0.05); focus = fieldFocus(e, pid: w.pid, &watch) }
    if !Self.keyboardIsOn(focus, watch, info) {
      var wrote: Bool?
      switch focusWrite(to: e, info, in: w, foreground: foreground) {
      case .there:
        // The app names the field by now. Nothing is written, and the look that follows is the one that counts.
        focus = fieldFocus(e, pid: w.pid, &watch)
      case .held(let why):
        throw marked(Self.returnHeld(why, w, info, value: value, sent: d.sent, byKeys: d.typed > 0 || d.combosSent > 0))
      case .write:
        // A read that failed is not an app that names nothing: nothing is written on it.
        guard focus != .unread else { throw refused(.unread) }
        // The looks before this write can wait on an app that is slow to answer: the stop is asked after them.
        try holdTheWrite(start, a, foreground, behind: nil)
        d.left = true
        let took = platform.setFocused(e)
        wrote = took
        // Every answer but the field is waited on, an app that names nothing among them (focusAfterWrite).
        if took { focus = focusAfterWrite(e, pid: w.pid, &watch) }
      }
      guard wrote != false, Self.keyboardIsOn(focus, watch, info) else {
        // A window of this one can take the keyboard while the app is asked: the caller is sent to it.
        if let over = windowOver(e, in: w) { throw refused(.window(over)) }
        if wrote != false, focus == .unread { throw refused(.unread) }
        throw refused(.notNamed(focus, other: watch.other.flatMap { platform.info($0) }.map(Self.called), wrote: wrote))
      }
    }
    guard let option = watch.option else { return watch.inside ? [:] : ["focused_at_confirm": true] }
    var said: JSON = ["option_at_confirm": true]
    if !info.secure, let row = platform.info(option), !row.secure {
      said["confirm_option"] = ["role": AXTree.shortRole(row.role), "label": AXTree.clean(AXTree.displayLabel(row), 40)]
    }
    return said
  }

  /// A table can report its entire content frame. Aim the wheel where the window and all enclosing
  /// scroll areas actually show the target, before testing for an overlapping hidden window.
  private func scrollPoint(_ element: P.Element, frame: CGRect, window: WindowInfo) throws -> CGPoint {
    var visible = frame.intersection(window.frame)
    var current = element
    for _ in 0..<64 {
      guard !visible.isEmpty, let parent = platform.parent(current) else { break }
      current = parent
      guard let box = platform.box(parent) else { continue }
      if box.role == "AXWindow" || box.role == "AXApplication" { break }
      if box.role == "AXScrollArea", let viewport = box.frame {
        visible = visible.intersection(viewport)
      }
    }
    guard !visible.isEmpty else {
      throw ScreenError(.badRequest, "scroll target is outside its visible area. Scroll its container instead", retryable: false)
    }
    return WindowSpace.center(visible)
  }

  func point(_ t: Target?, element: NodeInfo?, window w: WindowInfo) throws -> CGPoint? {
    switch t {
    case .point(let p)?:
      guard p.x >= 0, p.y >= 0, p.x <= w.frame.width, p.y <= w.frame.height else {
        throw ScreenError(.badRequest, "point \(Int(p.x)),\(Int(p.y)) is outside the window (\(Int(w.frame.width))×\(Int(w.frame.height)))")
      }
      return WindowSpace.toGlobal(p, frame: w.frame)
    case .ref?:
      return element?.frame.map(WindowSpace.center)
    case nil:
      return nil
    }
  }

  private func perform(_ e: P.Element, _ action: String, _ d: Delivery) throws {
    d.left = true
    try check(d.went(platform.perform(e, action: action, timeout: action == "AXShowMenu" ? 0.5 : 2)), action)
  }

  /// Throws for an action that did not certainly happen. An uncertain failure says so, in words and as
  /// `reason: delivery_unknown`, since sending it again could do it twice. A refusal that is certain carries
  /// `reason: unsupported_action`. A caller that has another way to do the same thing tells the two apart by the
  /// reason, without reading the words. Showing an element is the one action that names no reason when it is
  /// uncertain: twice is the same as once, so a caller may go on and scroll another way.
  private func check(_ r: AXOutcome, _ action: String) throws {
    try refuseDenied(r)
    let uncertain: JSON = action == "AXScrollToVisible" ? [:] : ["reason": "delivery_unknown"]
    switch r {
    case .ok: return
    case .stillRunning:
      // An open menu blocks AXShowMenu until it closes, so that counts as done; a stuck press does not.
      if action == "AXShowMenu" { return }
      throw ScreenError(.timeout, "\(AXTree.shortAction(action)) did not return within 2 s; read the element before retrying", extra: uncertain)
    case .unsupported(let why):
      throw ScreenError(.failed, "\(AXTree.shortAction(action)) is not supported here (\(why))", extra: ["reason": "unsupported_action"])
    case .failed(let why):
      throw ScreenError(.failed, "\(AXTree.shortAction(action)) failed (\(why)); it may have happened, so read the element before retrying",
                        extra: uncertain)
    }
  }

  /// Throws for a write that did not certainly happen. One the app answered with an error after it was sent may have
  /// landed, and says so as a reason: the same text sent another way, as keys, would be there twice. `instead` is
  /// what the refusal for a read-only value names in place of the write. The default is for text that was to be
  /// added or cleared, which keys do; a set_value replaces what a control holds and names its own way
  /// (ValueLadder.insteadOfWrite). `after` is the act's delivery where this write can follow input of the same act
  /// (a press for a page's focus, an earlier way of writing a value): a write that was not asked then does not say
  /// that nothing was sent.
  private func write(_ r: AXOutcome, _ what: String, instead: String = "Send key events instead: type or keys", after d: Delivery? = nil) throws {
    try refuseDenied(r)
    switch r {
    case .ok, .stillRunning: return
    // A read-only attribute: the write was never sent (`left` was set before asking, and at most a focus for a confirm
    // came first), and the same call would be refused again, so it is not retryable. The reason says that nothing was
    // written, which leaves keys as a way in that sends nothing twice.
    case .unsupported(let why) where r.isNotSettable("AXValue"):
      throw ScreenError(.failed, "the element refused \(what) (\(why)); nothing was written. \(instead)",
                        retryable: false, extra: ["reason": "not_settable"])
    // Not asked: the app did not answer whether the attribute can be written. Nothing is known about it and this
    // write was not sent, and the app may answer the next time, so this one may be sent again. What the act sent
    // before it stays, and the sentence says which of the two it is (Delivery.nothingSent).
    case .unsupported(let why) where r.isSettableUnknown("AXValue"):
      throw ScreenError(.failed, "\(what) was not written (\(why)); \(d?.nothingSent ?? "nothing was sent")", retryable: true, extra: ["reason": "settable_unknown"])
    // Any other certain refusal: the element does not take this write, and would not the next time.
    case .unsupported(let why):
      throw ScreenError(.failed, "the element refused \(what) (\(why)); nothing was written. Use another target or value, or key events",
                        retryable: false, extra: ["reason": "unsupported_action"])
    case .failed(let why):
      throw ScreenError(.failed, "writing \(what) failed (\(why)); it may have happened, so read the element before retrying", extra: ["reason": "delivery_unknown"])
    }
  }

  /// Accessibility is off for the helper: nothing was done, and no event fallback would get further.
  private func refuseDenied(_ r: AXOutcome) throws {
    if r.isDenied { throw ScreenError(.noGrant, "The user must grant Clara Screen Accessibility access in System Settings", retryable: false) }
  }

  /// Text read back from a field compared with what was written: \r\n and \r count as \n, since fields store line
  /// ends their own way. Follows vercel-labs/agent-desktop (Apache-2.0), core/tree/value_matches.rs.
  static func sameText(_ a: String, _ b: String) -> Bool { normalizeLineEnds(a) == normalizeLineEnds(b) }
  static func normalizeLineEnds(_ s: String) -> String {
    s.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
  }
  /// A value read back compared with what was written. A stepper holds a number, so "5" written and "5.0" read are
  /// the same value there; everything else compares as text.
  static func sameValue(_ a: String, _ b: String, role: String) -> Bool {
    if sameText(a, b) { return true }
    guard role == "AXIncrementor", let x = Double(a.trimmingCharacters(in: .whitespaces)), let y = Double(b.trimmingCharacters(in: .whitespaces)) else { return false }
    return x == y
  }

  /// Waits up to half a second for a field to read `text`.
  private func waitForText(_ e: P.Element, _ text: String) -> Bool {
    for _ in 0..<10 {
      if let v = platform.value(e), Self.sameText(v, text) { return true }
      platform.pause(0.05)
    }
    if let v = platform.value(e), Self.sameText(v, text) { return true }
    return false
  }

  /// Waits up to half a second for a field's value to differ from `before`.
  private func waitForChange(_ e: P.Element, from before: String) -> String? {
    for _ in 0..<10 {
      if let v = platform.value(e), !Self.sameText(v, before) { return v }
      platform.pause(0.05)
    }
    if let v = platform.value(e), !Self.sameText(v, before) { return v }
    return nil
  }

  /// Waits for an app that is still taking in the keys of a text: the field reads as if only the start of the text
  /// had been typed (`arriving`). A web editor can take a key more slowly than the keys are sent, and was seen 600
  /// characters behind at the end of a text of 2,000. The wait goes on while the field grows. It ends when nothing
  /// has come for two seconds, and the caller judges what the field holds then. A field that still grows after
  /// fifteen seconds is refused: keys are on their way, so nothing may be written or submitted on top of them.
  private func waitForRest(_ e: P.Element, now first: String?, start: Date, _ a: ActRequest, _ foreground: Bool, app: String,
                           arriving: (String) -> Bool) throws -> String? {
    guard var last = first, arriving(last) else { return first }
    let began = now()
    var still = 0
    for _ in 0..<150 {
      if still >= 20 { return last }
      if now().timeIntervalSince(began) >= 15 { break }
      try holdTheWrite(start, a, foreground, behind: Self.stillArriving(app))
      platform.pause(0.1)
      guard let value = platform.value(e), value != last else { still += 1; continue }
      last = value
      still = 0
      if !arriving(value) { return value }
    }
    throw ScreenError(.failed, Self.stillArriving(app), retryable: false,
                      extra: ["reason": "delivery_unknown", "typed_length": Self.normalizeLineEnds(a.text ?? "").count,
                              "actual_length": Self.normalizeLineEnds(last).count])
  }
  static func stillArriving(_ app: String) -> String {
    "All the keys were sent and \(app) is still taking them in, so wait and read the field before sending anything more"
  }

  /// The text control a `type` goes into, with what it held and what was selected in it before anything was sent.
  typealias TypeTarget = (element: P.Element, role: String, before: String?, selected: String?)

  /// Only text controls support paste and readback. Browsers can enable Paste even when a page or canvas
  /// has keyboard focus and expects individual keystrokes.
  ///
  /// A `type` with no target goes to whatever the app names as its keyboard focus, read here before anything is
  /// sent. A password field stops it. Anything else is typed at, a text control or not, since keys act on rows,
  /// pages and canvases too, and `went` is what it was, for the reply to name. One focus is refused: the frame a
  /// browser draws around a page (keyboardIsOnBrowserFrame), where text reaches no field.
  private func resolveTypeTarget(_ a: ActRequest, element: P.Element?, info: NodeInfo?, window w: WindowInfo, _ d: Delivery,
                                 went: inout NodeInfo?) throws -> TypeTarget? {
    func textControl(_ e: P.Element, _ info: NodeInfo) -> TypeTarget? {
      guard info.enabled, !info.secure, AXTree.textRoles.contains(info.role) else { return nil }
      return (e, info.role, platform.value(e), platform.selectedText(e))
    }
    if let element, let info { return textControl(element, info) }
    if platform.isFocusedSecure(pid: w.pid) { throw secureFocus(d) }
    guard let (focused, info) = try keyboardOfUntargetedText(w) else { return nil }
    if info.secure { throw secureFocus(d) }
    let target = textControl(focused, info)
    if target == nil, Self.carriesText(a.text), keyboardIsOnBrowserFrame(focused, info, in: w) { throw Self.noTextFocus(w, info, keys: false) }
    went = info
    return target
  }

  /// What has the keyboard, for a text that names no element, read before any of it is sent. Only a look that was
  /// answered can say that no password field has it, and that it is not on the frame around a page. An app that
  /// answers that nothing has its keyboard is such an answer (nil), and it is typed at as before, since keys reach
  /// an app like that all the same. A look that failed is not: the app did not say, or what it named does not say
  /// what it is. Nothing is typed then, and the refusal names the way that needs no such look.
  private func keyboardOfUntargetedText(_ w: WindowInfo) throws -> (element: P.Element, info: NodeInfo)? {
    switch platform.focusReading(pid: w.pid) {
    case .nothing: return nil
    case .unread: throw Self.keyboardUnread(w)
    case .named(let focused):
      guard let info = platform.info(focused) else { throw Self.keyboardUnread(w) }
      return (focused, info)
    }
  }

  /// The same refusal for keys sent with no target, where one of them makes text: a letter, a digit, a sign or a
  /// space, alone or with Shift. A page that listens for such keys hears none of them from the frame. Keys an app
  /// takes anywhere still go: a shortcut, Tab, Return, Escape, an arrow.
  private func refuseTextKeysOnBrowserFrame(_ w: WindowInfo) throws {
    guard let focused = platform.focusedElement(pid: w.pid), let info = platform.info(focused),
          keyboardIsOnBrowserFrame(focused, info, in: w) else { return }
    throw Self.noTextFocus(w, info, keys: true)
  }

  /// The one look at what has the keyboard before keys of the caller's own go with no target. They go to whatever
  /// the app names as its keyboard focus, and that is what is returned, for the reply to name. Keys of which one
  /// makes text are held by what the look finds: a password field, and the frame a browser draws around a page.
  /// They are held by a look that found nothing out, too. An app that does not answer, or names an element that
  /// does not say what it is, has not said that no password field has the keyboard. An app that answers that
  /// nothing has it is sent the keys as before, with nothing to name. Keys that make no text are sent whatever the
  /// look says, as before: a shortcut, Tab, Return, Escape, an arrow.
  private func keyboardOfUntargetedKeys(_ a: ActRequest, _ w: WindowInfo, _ d: Delivery) throws -> NodeInfo? {
    let text = a.keys.contains(where: Keys.isTextKey)
    switch platform.focusReading(pid: w.pid) {
    case .nothing: return nil
    case .unread:
      if text { throw Self.keysLookUnanswered(w) }
      return nil
    case .named(let focused):
      guard let info = platform.info(focused) else {
        if text { throw Self.keysLookUnanswered(w) }
        return nil
      }
      if text, info.secure { throw secureFocus(d) }
      if text, keyboardIsOnBrowserFrame(focused, info, in: w) { throw Self.noTextFocus(w, info, keys: true) }
      return info
    }
  }

  /// Whether the app said what has its keyboard focus, at a look in the middle of input: after a Tab or a Return
  /// of a text, and before a key that makes text and follows other keys. False for an app that does not answer and
  /// for one that names an element which does not say what it is. Such a look is taken once more after a moment
  /// before it counts, since an app can be busy with the key before it. A password field that this look names
  /// stops the input as the look before it does: the two are two reads, and the first may be the one that failed.
  private func keyboardLookAnswered(_ w: WindowInfo, _ d: Delivery) throws -> Bool {
    for again in [true, false] {
      switch platform.focusReading(pid: w.pid) {
      case .nothing: return true
      case .named(let focused):
        if let state = platform.state(focused) {
          if state.secure { throw secureFocus(d) }
          return true
        }
      case .unread: break
      }
      if again { platform.pause(0.05) }
    }
    return false
  }

  /// Whether a typed text has a character in it. A text of Tabs and Returns alone is how one moves through a
  /// window, as bare keys are.
  static func carriesText(_ text: String?) -> Bool { (text ?? "").contains { !movesFocus($0) } }

  /// Whether the keyboard is on the frame a browser draws around a page, and not in the page: the app names a
  /// group that fills the window, lies outside web content and has a web area under the window's middle.
  /// Characters sent then reach no field, and a Tab among them enters the page at its first field, so what follows
  /// it is typed there. Chrome is in that state right after a page load in a window that is not in front: it names
  /// its root group while the page says that one of its fields is active. Only this shape, which was seen: any
  /// other element that is not a text control is typed at as before. The role and the size are looked at first,
  /// from what is already read, so that a table, a canvas or a pane with the keyboard is not searched for a page.
  func keyboardIsOnBrowserFrame(_ focused: P.Element, _ info: NodeInfo, in w: WindowInfo) -> Bool {
    guard info.role == "AXGroup", let frame = info.frame, Self.fills(frame, w.frame), !platform.isInsideWebArea(focused) else { return false }
    return holdsWebArea(focused, at: CGPoint(x: w.frame.midX, y: w.frame.midY))
  }

  /// Whether an element's frame is the window's, within two points.
  static func fills(_ frame: CGRect, _ window: CGRect) -> Bool {
    abs(frame.minX - window.minX) <= 2 && abs(frame.minY - window.minY) <= 2
      && abs(frame.width - window.width) <= 2 && abs(frame.height - window.height) <= 2
  }

  /// Whether a web area lies inside the element and covers the point. The way down goes level by level and
  /// follows only what covers the point, so a row of tabs or of bookmarks beside the page is never read through.
  /// It ends at the first web area, and gives up after twelve levels or two hundred elements: a browser's page
  /// sits a few levels below its frame. An element that reports no frame is followed, since nothing rules it out.
  func holdsWebArea(_ e: P.Element, at point: CGPoint) -> Bool {
    var level = [e], seen = 0
    for _ in 0..<12 {
      var next: [P.Element] = []
      for above in level {
        for child in platform.children(above) {
          seen += 1
          guard seen <= 200 else { return false }
          guard let box = platform.box(child), box.frame?.contains(point) != false else { continue }
          if box.role == "AXWebArea" { return true }
          next.append(child)
        }
      }
      if next.isEmpty { return false }
      level = next
    }
    return false
  }

  /// Whether an act sends text to wherever the keyboard is: a `type` with a text, or keys of which one makes text
  /// (a letter, a digit, a sign or a space, alone or with Shift). The same acts a password field stops.
  static func sendsTextToTheKeyboard(_ a: ActRequest) -> Bool {
    switch a.op {
    case .type: return !(a.text ?? "").isEmpty
    case .keys: return a.keys.contains(where: Keys.isTextKey)
    default: return false
    }
  }

  /// Whether the app names a field of this window as its keyboard focus: a text control, or a password field. What
  /// has the keyboard is then read off that element, whether or not the window's page is in the tree. A field in
  /// another window of the app does not count, nor an element that does not say which window it is in: the keys of
  /// an act in front go to this window, to what has the keyboard in it once it is forward.
  private func keyboardIsInAField(_ w: WindowInfo) -> Bool {
    guard let focused = platform.focusedElement(pid: w.pid), platform.elementWindowIDs(focused).contains(w.id) else { return false }
    if platform.isFocusedSecure(pid: w.pid) { return true }
    guard let info = platform.info(focused) else { return false }
    return info.secure || AXTree.textRoles.contains(info.role)
  }

  /// The refusal for text, or keys that make text, sent with no element named into a browser's window whose page is
  /// out of the accessibility tree, or may be. Nothing was sent. `reason` and `no_page` are the ones a read of the
  /// window gives (`page_asked`, `page_hidden`) or, for a window that is not showing and whose tree could not be
  /// looked through for a page, `page_unknown`. `retryable` says whether the same call may go through.
  static func keyboardUnseen(_ w: WindowInfo, _ missing: WebContent.Missing, _ a: ActRequest) -> ScreenError {
    let held = a.op == .keys ? "no key was sent" : a.target == nil ? "nothing was typed" : "nothing was clicked or typed"
    return ScreenError(.failed, missing.unseenKeyboard(app: w.app, window: w.id, held: held), retryable: missing.retryable,
                       extra: ["reason": missing.reason, "no_page": missing.json])
  }

  /// The refusal for text, or keys that make text, sent with no target while the keyboard is on the frame around a
  /// page. Nothing was sent, and the same call would be refused again. The element is named by role and label, and
  /// so is the way on.
  static func noTextFocus(_ w: WindowInfo, _ focus: NodeInfo, keys: Bool) -> ScreenError {
    let what = keys ? "which holds the page, so keys that make text would reach nothing in it; no key was sent. Click in the page first, or name the element by its ref"
                    : "which holds the page and takes no text, so nothing was typed. Name the field by its ref, or click it first"
    return ScreenError(.failed, "\(w.app) has its keyboard focus on \(called(focus)), \(what)", retryable: false, extra: ["reason": "no_text_focus"])
  }

  /// The refusal for text, or keys that make text, sent in front with no element named, where the window's page
  /// was out of the accessibility tree when the act began and a field of the window had the keyboard then, and has
  /// it no longer now that the window is in front. An app can move its keyboard as one of its windows comes
  /// forward, and a page that was out of the tree is not back in it at once, so what has the keyboard now may not
  /// be there to read. Nothing was typed. The reason is `page_asked`, as for a page that was just asked for: a
  /// window that shows gets its page built, so the same call may go through.
  static func keyboardLeftTheField(_ w: WindowInfo, _ a: ActRequest) -> ScreenError {
    let held = a.op == .keys ? "no key was sent" : "nothing was typed"
    let asked = WebContent.Missing.asked
    return ScreenError(.failed, "the keyboard was in a field of window \(w.id) and is in none of its fields now that the window is in front, and the window's page was out of the accessibility tree when this began, so what has the keyboard now may not be in the tree yet, and it may be a password field; \(held). Send it again, when the page may be there, or read the window first",
                       retryable: asked.retryable, extra: ["reason": asked.reason, "no_page": asked.json])
  }

  /// Reserve proactive paste for likely replacement triggers and non-ASCII input. Ordinary typing should
  /// leave clipboard history alone and avoid bracketed paste in terminals.
  /// Returns `pasted: true` when paste was pressed (the field holds the text, an identical selection was replaced,
  /// the field is unreadable, or a text area does not show it: events must not double-send), or `pasted: false`
  /// when no paste was pressed and events should run instead. A missing paste in a one-line field or a blank
  /// text area throws unless a selection already held that text. Keys never follow a pressed paste.
  /// `changed` is nil where the value cannot show what the paste did.
  /// A request that keeps the pasteboard out of the act (`paste: false`) is `pasted: false` too.
  ///
  /// A pasted text is read back as a typed one is (pasteRead). `changed` is true only for a field that holds what
  /// it held with the text in it. One that changed to anything else throws `value_mismatch`: the app pasted
  /// something other than the text, or the field rewrote it, and either way nothing is repaired and nothing is
  /// submitted. So does a press the app had not answered when the look was over, with the text not in the field
  /// (pasteUnanswered): that app may paste yet, from a pasteboard that no longer holds the text.
  private func tryAtomicPasteType(_ a: ActRequest, _ w: WindowInfo, target: TypeTarget?,
                                  focusedNow: Bool, start: Date, foreground: Bool, _ d: Delivery) throws -> (attempted: Bool, pasted: Bool, path: String?, changed: Bool?) {
    guard a.op == .type, a.method != .event, !w.systemChrome, let target,
          let text = a.text, text.count > 1, !text.contains(where: Self.movesFocus),
          text.contains(where: { $0 == "@" || !$0.isASCII }) else {
      return (false, false, nil, nil)
    }
    if !foreground { try checkKeyWindow(w) }
    try checkCancelled(start, a, foreground)
    if focusedNow, a.paste { platform.pause(0.05) }   // let WebKit re-validate Edit > Paste after taking focus
    // The look at the field once the paste is pressed, taken with the text still on the pasteboard (Runner.paste):
    // what the field reads, and whether the app had answered the press when the look ended without the text there.
    var read = PasteRead.asBefore, pauses = 0, unanswered = false
    d.pasteLook = { [self] answered in
      read = pasteRead(target.element, before: target.before, text: text, pauses: &pauses, staged: true)
      unanswered = read != .holds && !answered()
      return read == .holds
    }
    guard let path = try paste(text, a, w, start: start, foreground: foreground, d) else { return (true, false, nil, nil) }
    d.went()
    if unanswered { throw Self.unsubmitted(Self.pasteUnanswered(app: w.app, restored: d.restoration == "restored"), a) }
    // The looks that are left, with the pasteboard put back: a field can show a moment late what its app took
    // in time.
    if read != .holds { read = pasteRead(target.element, before: target.before, text: text, pauses: &pauses, staged: false) }
    switch read {
    case .holds: return (true, true, path, true)
    case .other(let now, let wrong): throw Self.unsubmitted(Self.pastedMismatch(expected: text, actual: now, wrong), a)
    // If value is unreadable now, avoid double-sending via events.
    case .unread: return (true, true, path, nil)
    case .asBefore:
      // Replacing a selection identical to `text` leaves the field value unchanged; never double-type it. That the
      // text occurs somewhere in the field does not show that: the selection read before the paste does.
      if let before = target.before, TypedReadback.typedOver(before: before, typed: text, selected: target.selected) {
        return (true, true, path, false)
      }
      // A composer can expose a space as its empty value. If the app acknowledged Paste but still reports
      // that blank value, stop before a later step can send a message. Never replay a paste on this evidence.
      if TypedReadback.mirrors(role: target.role) { throw Self.typedNowhere(pasted: true) }
      if target.role == "AXTextArea", let before = target.before, before.allSatisfy({ $0.isWhitespace }),
         text.contains(where: { !$0.isWhitespace }) {
        throw Self.unsubmitted(ScreenError(.failed, "Edit > Paste was pressed but the text area still reads as blank. Some editors hide their contents. Check the window visually before sending anything more.",
                                           retryable: false, extra: ["reason": "delivery_unknown", "fallback": "paste"]), a)
      }
      return (true, true, path, nil)
    }
  }

  // MARK: set_value

  /// What the field that was aimed at holds, set against the value asked for (ValueVerdict). Read again up to
  /// `looks` times, 50 ms apart, while it does not show the value: a write can show a moment late, and one that did
  /// land must not be typed over. `held` is what the field read before anything was sent.
  private func readValue(_ e: P.Element, _ info: NodeInfo, wanted: String, since held: String?, looks: Int) -> ValueVerdict {
    guard ValueMatch.compares(role: info.role, subrole: info.subrole, secure: info.secure) else { return .unreadable }
    var left = looks
    while true {
      let verdict = ValueVerdict.judge(before: held, after: platform.value(e), wanted: wanted, role: info.role, subrole: info.subrole)
      if verdict == .holds || verdict == .unreadable || left <= 0 { return verdict }
      platform.pause(0.05)
      left -= 1
    }
  }

  /// What else the app names as its keyboard focus in the window of a field of a web page, before something is
  /// written to that field: another element of this window, with what it is, or nil. Nil is an answer: the app
  /// names nothing, the field itself, or an element of another window. A look that failed is none: the app did not
  /// say, or what it named does not say which window it is in or what it is. A password field with the page's
  /// focus would take what is written then, so where the write follows that focus (`followsFocus`) nothing is
  /// written, and the same call may be sent again, since it looks again. `text`: text is written, not a value.
  private func focusBeside(_ e: P.Element, _ info: NodeInfo, in w: WindowInfo, followsFocus: Bool, text: Bool) throws -> (element: P.Element, info: NodeInfo)? {
    switch platform.focusReading(pid: w.pid) {
    case .nothing: return nil
    case .unread:
      if followsFocus { throw Self.focusLookFailed(w, info, text: text, named: false) }
      return nil
    case .named(let other):
      if other == e { return nil }
      let windows = platform.elementWindowIDs(other)
      // An element of another window is an answer, whatever else it says of itself.
      if !windows.isEmpty, !windows.contains(w.id) { return nil }
      guard !windows.isEmpty, let otherInfo = platform.info(other) else {
        if followsFocus { throw Self.focusLookFailed(w, info, text: text, named: true) }
        return nil
      }
      return (other, otherInfo)
    }
  }

  /// The look before text is written through accessibility to a field of a web page (`type` with method ax), and
  /// before the value that is written in its place where the field does not take the text. A page whose engine
  /// sends a written value to the field with the page's focus is taken to send written text there too, so this is
  /// the look a value gets (setValue), with nothing pressed. A password field or another text field of the page
  /// that has that focus stops it, and so does a look that failed. Text for a password field is a secret: it is
  /// written only while the page's focus is known to be on that field.
  private func holdTextFromAnotherField(_ e: P.Element, _ info: NodeInfo, in w: WindowInfo) throws {
    guard platform.isInsideWebArea(e), !platform.listsAttribute(e, "ChromeAXNodeId") else { return }
    let other = try focusBeside(e, info, in: w, followsFocus: true, text: true)
    let onIt = platform.state(e)?.focused == true
    if info.secure {
      if !onIt || other != nil { throw Self.secretTextWithoutThePagesFocus(w) }
      return
    }
    guard let other else { return }
    if other.info.secure { throw Self.textOnPassword(w, info) }
    if !onIt, AXTree.textRoles.contains(other.info.role), platform.isInsideWebArea(other.element) {
      throw Self.textOnAnotherField(w, field: info, other: other.info)
    }
  }

  /// Puts a value into a field by the ways its role and the method allow (ValueLadder.ways), reading the field that
  /// was aimed at after each. The first way that leaves the value there ends it. A field that reads as it did
  /// before, or holds something else, after the last way is a refusal and never ok; with `confirm` the caller's
  /// check refuses it instead, before anything is submitted. `front` brings the window forward for the keys of
  /// method foreground. Returns the method the reply names, and the effect where the field's own value decides it.
  private func setValue(_ a: ActRequest, _ w: WindowInfo, _ e: P.Element, _ info: NodeInfo?, before: AXState?, at point: CGPoint?,
                        start: Date, attachedDialog: UInt32? = nil, _ d: Delivery, _ extra: inout JSON, front: () throws -> Void) throws -> (method: String, effect: Effect?) {
    let text = a.text ?? "", foreground = a.method == .foreground
    guard let info else {
      d.left = true
      try write(d.went(platform.setValue(e, text)), "the value")
      return ("ax", nil)
    }
    let inWeb = platform.isInsideWebArea(e)
    let compares = ValueMatch.compares(role: info.role, subrole: info.subrole, secure: info.secure)
    let was = compares ? before?.value : nil
    let rawWays = ValueLadder.ways(method: a.method, role: info.role, secure: info.secure, inWeb: inWeb)
    let ways = attachedDialog == nil ? rawWays : rawWays.filter { $0 != .keys }
    if let dialogWindow = attachedDialog, ways.isEmpty {
      throw attachedDialogPointerRefusal(dialogWindow: dialogWindow, host: w)
    }
    let already = was.map { ValueMatch.same($0, text, role: info.role, subrole: info.subrole) } ?? false
    // A field that holds the value already is left alone where a write is more than a write: in a web page it can
    // land in another field, through a text view's selection it counts as an edit, and by keys it is typed again.
    if already, inWeb || ways.first != .value { return ("ax", a.confirm ? nil : .noEffect) }

    // In a web page a value written to an input goes to whichever field has the page's focus (WebKit), or nowhere.
    // So the field is pressed first, which moves that focus without bringing the app forward. What the app then
    // names as its focus in this window is looked at. A password field stops the write, since the value could go
    // there unseen. So does another text field of the page while the field does not say that it has the page's
    // focus, where the page's engine sends a written value to the field with that focus: the value would replace
    // what the other field holds, and that is known before anything is written. A field that says it has the
    // page's focus is written to, since that is where such a value goes, and any other text field the app names
    // is kept and read again after the write.
    // A password field in a page is not pressed, and its value is not read. Where a written value goes to the
    // field with the page's focus, it is written only while that focus is known to be on the password field: the
    // field says so, and the app names no other element of this window. Anything less, a look that failed
    // included, and the secret could go into a field that shows it.
    if inWeb, info.secure, !platform.listsAttribute(e, "ChromeAXNodeId") {
      var onIt = platform.state(e)?.focused == true
      if onIt {
        switch platform.focusReading(pid: w.pid) {
        case .unread: onIt = false
        case .nothing: break
        case .named(let other):
          if other != e {
            let windows = platform.elementWindowIDs(other)
            onIt = !windows.isEmpty && !windows.contains(w.id)
          }
        }
      }
      if !onIt { throw Self.passwordWithoutThePagesFocus(w) }
    }
    var onPage = !inWeb
    var rival: (element: P.Element, info: NodeInfo, before: String?)?
    if inWeb, !info.secure, AXTree.textRoles.contains(info.role), ways.first != .keys {
      let focused = platform.state(e)?.focused
      var fieldFocused = focused == true
      onPage = fieldFocused
      var pressed = false
      var focusedByCaret = false
      if ValueLadder.pressesFirst(role: info.role, secure: info.secure, inWeb: inWeb, focused: focused, actions: info.actions) {
        d.left = true
        let press = d.went(platform.perform(e, action: "AXPress", timeout: 2))
        try refuseDenied(press)
        if press == .ok {
          pressed = true
          onPage = true
          extra["focus_press"] = true
          platform.pause(0.03)
          // A page can turn a field into a password field as it takes the focus. Nothing is written to one on the
          // strength of what was read before, and nothing more is read from it.
          // A field that does not answer after the press is not known to be no password field.
          guard let pressedField = platform.state(e) else { throw Self.fieldUnread(.pressed) }
          if pressedField.secure { throw Self.becamePassword(written: true, clicked: false) }
          fieldFocused = pressedField.focused == true
        }
      }
      // Chromium writes a value to the element it was written to, and its elements list this attribute. Any other
      // engine is taken to send it to the field with the page's focus, as WebKit does.
      let followsFocus = !platform.listsAttribute(e, "ChromeAXNodeId")
      // WebKit AXPress fires a click on contenteditable editors without focusing them. Writing AXSelectedTextRange
      // (caretToEnd) moves page focus to both plain inputs and contenteditable editors without bringing the browser
      // to the front.
      if !fieldFocused, followsFocus, ValueLadder.plainTextRoles.contains(info.role) {
        try holdTheWrite(start, a, foreground, behind: pressed ? Self.pressedNotWritten : nil)
        if platform.caretToEnd(e) {
          d.left = true
          focusedByCaret = true
          platform.pause(0.03)
          guard let rangedField = platform.state(e) else { throw Self.fieldUnread(pressed ? .pressed : .focusedForValue) }
          if rangedField.secure { throw Self.becamePassword(written: true, clicked: false, pressed: pressed) }
          if rangedField.focused == true { onPage = true; fieldFocused = true }
        }
      }
      // What else the app names as its keyboard focus in this window. A look that failed is not a look that found
      // nothing there: where the write would follow the page's focus, nothing is written on one (focusBeside).
      func besideTheField() throws -> (element: P.Element, info: NodeInfo)? {
        try focusBeside(e, info, in: w, followsFocus: followsFocus, text: false)
      }
      // Both have to say it: the app names another text field of the page, and the field itself does not say that
      // it has the page's focus. Either can be a moment behind, and one of them alone refuses nothing.
      func wouldTakeTheWrite(_ other: (element: P.Element, info: NodeInfo)) -> Bool {
        followsFocus && !other.info.secure && AXTree.textRoles.contains(other.info.role) && platform.isInsideWebArea(other.element)
          && platform.state(e)?.focused != true
      }
      var beside = try besideTheField()
      // A press or caret write that was taken can take a moment to show, in what the field says or in what the app names.
      if pressed || focusedByCaret {
        var looks = 6
        while let other = beside, wouldTakeTheWrite(other), looks > 0 {
          platform.pause(0.05)
          beside = try besideTheField()
          looks -= 1
        }
      }
      if let other = beside {
        if other.info.secure { throw Self.focusOnPassword(w, info) }
        if wouldTakeTheWrite(other) { throw Self.focusOnAnotherField(w, field: info, other: other.info) }
        if AXTree.textRoles.contains(other.info.role) { rival = (other.element, other.info, platform.value(other.element)) }
      }
    }
    /// A write that left this field without the value and put it in the field the app named instead.
    func refuseLanding(_ verdict: ValueVerdict) throws {
      // The look before the write knows only what the app named then. A field it names after a write that did not
      // show is read for the value as well.
      if inWeb { try refuseALandingSeenAfter(verdict, of: text, in: e, info, w, known: rival?.element) }
      guard let rival, WriteLanding.judge(verdict: verdict, wanted: text, rivalBefore: rival.before, rivalAfter: platform.value(rival.element),
                                          rivalRole: rival.info.role) == .elsewhere else { return }
      throw Self.wroteElsewhere(field: info, other: rival.info)
    }
    // A stop, a lock, the person's own input or a lease that ran out holds every write below, and says what went
    // before it: a write by an earlier way, a selection the app answered and did not show, or the press alone.
    var wrote = false
    var ranged = false
    func hold(pressed: Bool) throws {
      try holdTheWrite(start, a, foreground, behind: wrote ? Self.writtenNotShown : ranged ? Self.selectionNotShown : pressed ? Self.pressedNotWritten : nil)
    }

    var method = "ax"
    var last = ValueVerdict.ignored
    var keysRefused: ScreenError?   // what stopped the keyboard before any key went, as a repair
    ladder: for way in ways {
      switch way {
      case .value, .otherKind:
        try hold(pressed: extra["focus_press"] != nil)
        d.left = true
        let r = d.went(platform.setValue(e, text, otherKind: way == .otherKind))
        if case .unsupported = r {} else { wrote = true }
        // A value that the control refuses after an earlier way of this act went is refused in the same words but
        // for one clause: nothing was written is true of the value alone, so the refusal says what did go. A value
        // that the app did not answer for is not refused by the control. Its sentence speaks of what was sent, and
        // is left as it is.
        if way == .value, case .unsupported = r, !r.isSettableUnknown("AXValue"), wrote || ranged, !(foreground && ways.contains(.keys)) {
          do {
            try write(r, "the value", instead: ValueLadder.insteadOfWrite(role: info.role, subrole: info.subrole, actions: info.actions, secure: info.secure))
          } catch let refused as ScreenError {
            throw Self.refusedAfter(wrote ? Self.writtenNotShown : Self.selectionNotShown, refused)
          }
        }
        if way == .otherKind {
          // A control with one kind of value has nothing more to offer.
          try refuseDenied(r)
          if case .unsupported = r { continue }
        } else if case .unsupported = r, foreground, ways.contains(.keys) {
          continue   // not settable: with the window in front the keys carry it
        } else {
          try write(r, "the value", instead: ValueLadder.insteadOfWrite(role: info.role, subrole: info.subrole, actions: info.actions, secure: info.secure), after: d)
        }
        last = readValue(e, info, wanted: text, since: was, looks: 5)
        try refuseLanding(last)
      case .selection:
        // In a web page the selection is the page's own: only for a field that has its focus. An empty text is not
        // a repair this way, as before; a text view is cleared by it.
        guard onPage, !text.isEmpty || ways.first == .selection else { continue }
        try hold(pressed: extra["focus_press"] != nil)
        d.left = true
        // The selection is written in two steps, the range and then the text. An answer that does not say whether a
        // step was taken leaves the text perhaps replaced, or selected for whatever is sent next. So nothing follows
        // it, as nothing follows an uncertain value write: the next way's refusal would say that nothing was sent,
        // and keys would add to a write that lands late. Only a certain refusal goes on to the next way.
        let replaced = d.went(platform.replaceTextViaSelection(e, text))
        if case .unsupported = replaced { ranged = ranged || replaced.wasAnswered } else { wrote = true }
        if case .failed = replaced { try write(replaced, "the text through its selection") }
        guard replaced == .ok else { continue }
        last = readValue(e, info, wanted: text, since: was, looks: 10)
        if last == .holds, ways.first != .selection { extra["fallback"] = "selected_text" }
        try refuseLanding(last)
      case .keys:
        let repair = ways.first != .keys
        let held = compares ? platform.value(e) : nil
        var selected: FieldSelection?
        // It holds the value by now (a write that showed late), or before anything went: no key is sent.
        if let held, ValueMatch.same(held, text, role: info.role, subrole: info.subrole) { last = .holds; break ladder }
        do {
          // Before the window is brought forward or clicked for the keys, and before the focus is written.
          try hold(pressed: extra["focus_press"] != nil)
          if foreground { try front() }
          else {
            do { try checkKeyWindow(w) } catch let refused as ScreenError where refused.code == .needsForeground {
              // As for a type by ref, a click in the field can make its window the key one. Only where the caller
              // asked for the keys (a repair does not reach into a window that is not key), and only where the app
              // names another window as the one with its keyboard: one that does not say gets no click. A modal
              // window of the app keeps the keyboard whatever is clicked behind it, so there is no click for that.
              guard !repair, !Self.heldByModalWindow(refused), keysGoToAnotherWindow(w), try focusFieldByClick(a, w, e, info, start: start, d) else { throw refused }
              extra["focus_click"] = true
              // The click went. A window that is still not key gets no key, and the refusal says that a click did go.
              do { try checkKeyWindow(w) } catch let still as ScreenError where still.code == .needsForeground { throw stillNotKey(w, still) }
            }
          }
          d.left = true
          var typed = a; typed.op = .type
          do {
            try focusForKeys(typed, w, e, info, start: start, foreground: foreground, d, &extra)
            platform.pause(0.05)   // let WebKit re-validate Edit > Select All and Paste after taking focus
            // What the field holds is selected, so that the paste, the keys or Delete replace it and nothing else.
            if held?.isEmpty != true { selected = try selectField(a, w, e, info, at: point, start: start, clicked: extra["focus_click"] != nil, d) }
            else if !AXTree.textRoles.contains(info.role) {
              // An empty stepper's field has nothing to select. The focus ladder above is for text fields, so what
              // the app names as its focus is looked at here.
              _ = try replacementFocus(e, in: w, info, clicked: extra["focus_click"] != nil, foreground: foreground)
            }
          } catch let kept as ScreenError where !repair && inWeb && Self.leftTheKeyboardWhereItWas(kept) && keyboardIsInPasswordField(of: w) {
            // The keyboard is in a password field of the page. It stayed there after the field was focused, or the
            // focus was not written at all, since from the background that write brings a WebKit browser forward
            // (the refusal `takes_front`). The refusal for any other element names method foreground, which for a
            // value is the write first: where the password field keeps the keyboard past the field's press, that
            // is stopped for it too. The click is the way that needs neither. A repair keeps the refusal it had,
            // which says that a write went before the keys were tried.
            throw Self.keysBesidePassword(w, info, clicked: kept.extra["focus_click"] != nil,
                                          focusAsked: kept.extra["reason"] as? String != "takes_front")
          }
        } catch let refused as ScreenError where repair && (refused.code == .needsForeground || refused.code == .failed) && d.typed == 0
                  && refused.extra["reason"] as? String != "secure_field" {
          // A field that became a password field is not read again, so that refusal goes out as it is.
          keysRefused = refused
          break ladder
        }
        // What the field held is selected by now, and the looks that followed took a moment. A stop, a lock, the
        // person's own input or a lease that ran out holds the text that was to replace it, and the refusal says
        // what the act leaves behind: the selection, which the next key replaces.
        if let selected { try holdTheWrite(start, a, foreground, behind: Self.selectedNotReplaced(selected)) }
        let r = try replaceByKeys(a, w, e, info, held: held, selected: selected, at: point, start: start, d, &extra, repair: repair)
        method = r.method
        last = r.verdict
      }
      if last == .holds || last == .unreadable { break }
      // A text field that changed and holds other text rewrites what it is given: sending it again changes nothing.
      if last == .other, AXTree.textRoles.contains(info.role) { break }
    }

    // With confirm the caller's check has the last word, before anything is submitted. That check knows of the
    // writes alone, and says of a field that reads as it did before them that nothing else was sent. So where the
    // keys that repair the writes were refused after input of their own (a Select All that was pressed, a click for
    // the keyboard, the field's own selection written), that refusal is the answer, as it is without confirm, and
    // it says first that nothing was submitted.
    //
    // The field is looked at once before that refusal. A write can show late: after the looks of the way that
    // made it, while the keys were at work. A field that holds the text by now took the write, so "did not take
    // the accessibility write" would be untrue of it. The caller's check compares the same way (sameValue), finds
    // the value there and submits, as it did before the keys' refusal was the answer.
    let repairSent = Self.sentBesidesTheWrite(d, extra)
    if a.confirm {
      if let keysRefused, repairSent {
        let now = platform.value(e)
        let holdsIt = now.map { Self.sameValue($0, text, role: info.role) } ?? false
        if !holdsIt {
          let refused = Self.notTyped(info, verdict: last, expected: text, actual: now, why: keysRefused, sent: true)
          throw ScreenError(refused.code, "nothing was submitted: \(refused.detail)", retryable: refused.retryable, extra: refused.extra)
        }
      }
      return (method, nil)
    }
    switch last {
    case .holds: return (method, already || !d.left ? .noEffect : .changed)
    case .unreadable: return (method, nil)
    case .ignored, .other:
      let now = platform.value(e)
      if let keysRefused { throw Self.notTyped(info, verdict: last, expected: text, actual: now, why: keysRefused, sent: repairSent) }
      if last == .other, let now {
        throw AXTree.textRoles.contains(info.role) ? Self.valueMismatch(expected: text, actual: now) : Self.holdsAnother(info, empty: now.isEmpty)
      }
      throw Self.writeIgnored(info, method: a.method, inWeb: inWeb)
    }
  }

  /// Where a value went that was written to a text field of a web page and left that field reading as it did
  /// before. The look before the write (setValue) knows what the app named then. A page can move its focus while
  /// the value is on its way, and an app can name a field a moment after the page gave it the focus, so the app is
  /// asked once more after such a write, where the page's engine sends a written value to the field with the
  /// page's focus. Another text field of the page that it names now and that holds the value ends the act: the
  /// next way would write or type the value a second time, and the reply would say ok for a page in which another
  /// field has lost what it held.
  ///
  /// `known` is the field the look before the write named. It was read before the write and after it, and is
  /// judged by that (WriteLanding). A field named only now was not read before, so the refusal says that it holds
  /// the value and not that it was replaced. An empty value shows nothing, since a field that is empty may have
  /// been empty all along. Whatever else the app names, and a look that failed, leave the act as it was: nothing
  /// was seen. That goes for a password field too, whose value is never read (Platform.value). A field that changed
  /// and holds other text was reached by the write, so there is nothing to look for.
  private func refuseALandingSeenAfter(_ verdict: ValueVerdict, of text: String, in e: P.Element, _ info: NodeInfo, _ w: WindowInfo,
                                       known: P.Element?) throws {
    guard verdict == .ignored, !text.isEmpty, AXTree.textRoles.contains(info.role), !platform.listsAttribute(e, "ChromeAXNodeId"),
          case .named(let other) = platform.focusReading(pid: w.pid), other != e, other != known,
          platform.elementWindowIDs(other).contains(w.id), platform.isInsideWebArea(other),
          let otherInfo = platform.info(other), AXTree.textRoles.contains(otherInfo.role),
          let holds = platform.value(other), ValueMatch.same(holds, text, role: otherInfo.role, subrole: otherInfo.subrole) else { return }
    throw Self.wroteElsewhereSeenAfter(w, field: info, other: otherInfo)
  }

  /// Selects what the app's keyboard focus holds: its Select All menu item, or with the window in front, where no
  /// menu lists one, the key itself. False when there is neither. Either way it is counted as a key that went
  /// (`combos_sent`), as a shortcut of a `keys` act is when its menu item is pressed: a refusal after it names it,
  /// since what it selected is selected wherever the keyboard was, and the next key would replace that.
  private func selectAll(_ a: ActRequest, _ w: WindowInfo, _ e: P.Element, at point: CGPoint?, start: Date, _ d: Delivery) throws -> Bool {
    let foreground = a.method == .foreground
    guard let combo = (try? Keys.parseSequence("cmd+a"))?.first else { return false }
    if !foreground { try checkKeyWindow(w) }
    try checkCancelled(start, a, foreground)
    if try platform.triggerMenuShortcut(pid: w.pid, combo: combo, before: { try self.beforeMenuPress(a, w, start, foreground) }) != nil {
      d.went()
      d.combosSent += 1
      return true
    }
    guard foreground else { return false }
    var keys = a; keys.op = .keys; keys.keys = [combo]
    try sendEvents(keys, w, element: e, globalPoint: point, start: start, foreground: true, d)
    return true
  }

  /// A refusal that ends the keys of a value before any went, with the keyboard still where it was: the app went
  /// on naming another element after the field was focused (`focus_elsewhere`), or the focus was not written,
  /// since from the background that write brings a WebKit browser forward (`takes_front`).
  private static func leftTheKeyboardWhereItWas(_ refusal: ScreenError) -> Bool {
    let reason = refusal.extra["reason"] as? String
    return reason == "focus_elsewhere" || reason == "takes_front"
  }

  /// Whether the app names a password field of this window as its keyboard focus: what stops a value write into
  /// a page (setValue), read the same way for the keys of one.
  private func keyboardIsInPasswordField(of w: WindowInfo) -> Bool {
    guard let other = platform.focusedElement(pid: w.pid), platform.elementWindowIDs(other).contains(w.id) else { return false }
    return platform.info(other)?.secure == true
  }

  /// Text fields have just gone through focusForKeys. Give a stepper time to answer too.
  private func replacementFocus(_ e: P.Element, in w: WindowInfo, _ info: NodeInfo, clicked: Bool, foreground: Bool) throws -> FieldFocus {
    var watch = FieldWatch<P.Element>()
    let focus = AXTree.textRoles.contains(info.role) ? fieldFocus(e, pid: w.pid, &watch) : settledFieldFocus(e, pid: w.pid, &watch)
    if focus == .unread { throw focusUnread(w, info, clicked: clicked) }
    if focus == .elsewhere || (focus == .nothing && watch.other != nil) {
      throw focusElsewhere(w, info, other: watch.other, foreground: foreground, clicked: clicked)
    }
    return focus
  }

  /// Puts the caret after the last character of what a field holds, and says whether the field then reports it
  /// there. The write answers yes or no, and an app can report the caret a moment after it took the write, as it
  /// can a selection (selectOwnText): the field is asked up to six times, a twentieth of a second apart. False for
  /// a field that does not take the write, where nothing is waited for, and for one that never reports the caret at
  /// its end.
  private func caretPutAtEnd(_ e: P.Element) -> Bool {
    guard platform.caretToEnd(e) else { return false }
    for look in 0..<FieldRange.looks {
      if platform.caretAtEnd(e) { return true }
      if look < FieldRange.looks - 1 { platform.pause(FieldRange.looksApart) }
    }
    return false
  }

  /// Selects what the field holds, so that a paste, keys or Delete replace it. Select All goes to whatever has the
  /// keyboard, and what follows it replaces everything there, so that has to be shown to be this field, in one of
  /// two ways.
  ///
  /// A text field the app names as its keyboard focus is it, when the app still names it after the Select All: a
  /// menu item pressed for it can move the focus.
  ///
  /// Anything else shows it by its own selection, which the Select All has to change: not the whole of its text
  /// before, the whole of it after. A field that reports the whole selected beforehand says nothing by reporting
  /// it afterwards, since it would with the keyboard somewhere else too, so its caret is put at the end first, and
  /// one that keeps its selection then is not given a Select All. Neither is one that reports no selection at all:
  /// on a control that does not edit text (a date's month), Select All selects the page around it. A stepper's
  /// field always goes this way, since the app naming it does not show that it edits text.
  ///
  /// Where it is not shown, nothing follows the Select All, which has changed a selection at most.
  ///
  /// An app can have no Select All to press: a browser that is not in front disables it. A text field the app
  /// names as its keyboard focus is then selected through its own selection (selectOwnText), which reaches that
  /// field and nothing else. Returns which of the two selected it.
  private func selectField(_ a: ActRequest, _ w: WindowInfo, _ e: P.Element, _ info: NodeInfo, at point: CGPoint?, start: Date, clicked: Bool, _ d: Delivery) throws -> FieldSelection {
    let focus = try replacementFocus(e, in: w, info, clicked: clicked, foreground: a.method == .foreground)
    let named = AXTree.textRoles.contains(info.role) && focus == .onField
    if !named {
      switch platform.selectionCovers(e) {
      case nil: throw Self.selectionUnconfirmed(w, info, .unreported)
      case true?:
        d.left = true
        guard caretPutAtEnd(e), platform.selectionCovers(e) == false else { throw Self.selectionUnconfirmed(w, info, .kept) }
      case false?: break
      }
    }
    guard try selectAll(a, w, e, at: point, start: start, d) else {
      if named, try selectOwnText(e, in: w, info, d) { return .ownRange }
      throw Self.noSelectAll(w, info, ownSelectionTried: named)
    }
    var watch = FieldWatch<P.Element>()
    var after = fieldFocus(e, pid: w.pid, &watch)
    // An app that named the field gets a moment to name it again after the press of a menu item.
    if named { for _ in 0..<3 where after != .onField { platform.pause(0.03); after = fieldFocus(e, pid: w.pid, &watch) } }
    if after == .elsewhere {
      throw Self.selectionUnconfirmed(w, info, .wentElsewhere(watch.other.flatMap { platform.info($0) }.map(Self.called) ?? "another element"))
    }
    if named {
      if after == .onField { return .selectAll }
      throw Self.selectionUnconfirmed(w, info, .unnamed)
    }
    for look in 0..<4 {
      if platform.selectionCovers(e) == true { return .selectAll }
      if look < 3 { platform.pause(0.03) }
    }
    throw Self.selectionUnconfirmed(w, info, .unshown, appNamesIt: focus == .onField)
  }

  /// Selects what a text field holds through the field's own selection, for an app with no Select All to press.
  /// Only for a field the app names as its keyboard focus. The whole range is written to this field and to nothing
  /// else, so keys that go somewhere else after it replace nothing there. Two things have to show before any key
  /// follows. The field shows the write: it reports the whole of its text selected afterwards, and did not before.
  /// One that reported the whole selected beforehand has its caret put at the end first, so that the report is
  /// the write's and not an old one. And the app still names the field as its keyboard focus after the write.
  ///
  /// False where the field reports no selection, keeps the one it had, does not take the range, or does not show
  /// the whole selected within a third of a second: the write has changed a selection at most, and the caller
  /// refuses as it did before there was this way. A focus that moved is the refusal a Select All gets for it.
  private func selectOwnText(_ e: P.Element, in w: WindowInfo, _ info: NodeInfo, _ d: Delivery) throws -> Bool {
    switch platform.selectionCovers(e) {
    case nil: return false
    case true?:
      d.left = true
      guard caretPutAtEnd(e), platform.selectionCovers(e) == false else { return false }
    case false?: break
    }
    // A selection that is written is input: the text it covers is what the next key replaces. The write answers yes
    // or no, and a no does not say that nothing happened, so it counts as sent either way.
    d.went()
    // A refusal after it names it (`selection_written`), as one after a Select All carries its count.
    d.selectionWritten = true
    guard platform.selectWholeText(e) else { return false }
    // An app can report a selection a moment after it took the write.
    var shown = false
    for look in 0..<FieldRange.looks {
      if platform.selectionCovers(e) == true { shown = true; break }
      if look < FieldRange.looks - 1 { platform.pause(FieldRange.looksApart) }
    }
    guard shown else { return false }
    var watch = FieldWatch<P.Element>()
    var after = fieldFocus(e, pid: w.pid, &watch)
    for _ in 0..<3 where after != .onField { platform.pause(0.03); after = fieldFocus(e, pid: w.pid, &watch) }
    if after == .elsewhere {
      throw Self.selectionUnconfirmed(w, info, .wentElsewhere(watch.other.flatMap { platform.info($0) }.map(Self.called) ?? "another element"), by: .ownRange)
    }
    guard after == .onField else { throw Self.selectionUnconfirmed(w, info, .unnamed, by: .ownRange) }
    return true
  }

  /// The keyboard way of a set_value, once the keyboard is on the field and what the field held is selected
  /// (selectField): Edit > Paste where the method uses the pasteboard, else the keys, and the field read
  /// back. A paste that was pressed is the last thing sent, whatever the field reads then: keys after it would go
  /// where the paste went, and on top of a paste that shows late. Text that is not in the field afterwards is a
  /// refusal, since nothing may send it again. `held` is what the field read just before, and `selected` how that
  /// was selected (nil where it read empty and nothing was); `repair` is whether accessibility writes went first.
  private func replaceByKeys(_ a: ActRequest, _ w: WindowInfo, _ e: P.Element, _ info: NodeInfo, held: String?, selected: FieldSelection?, at point: CGPoint?,
                             start: Date, _ d: Delivery, _ extra: inout JSON, repair: Bool) throws -> (method: String, verdict: ValueVerdict) {
    let text = a.text ?? "", foreground = a.method == .foreground
    let plain = foreground ? "foreground" : "event"
    /// The field holds other text: one more replacement through its selection where accessibility may be used,
    /// else the mismatch, in lengths. Not once the app named another element while the keys went: that write
    /// puts the whole text in the field, and part of it may be in the other element already.
    func settle(_ verdict: ValueVerdict, method: String, pasted: Bool = false) throws -> (method: String, verdict: ValueVerdict) {
      guard verdict == .other else { return (method, verdict) }
      let now = platform.value(e) ?? ""
      var watch = FieldWatch<P.Element>()
      if a.method != .event, d.strayed == nil, fieldFocus(e, pid: w.pid, &watch) == .onField,
         try theRepairMayGo(start, a, foreground, pasted: pasted),
         d.went(platform.replaceTextViaSelection(e, text)) == .ok,
         readValue(e, info, wanted: text, since: now, looks: 10) == .holds {
        extra["fallback"] = "selected_text"; extra["menu_item"] = nil; extra["repaired"] = true
        return (foreground ? plain : "ax", .holds)
      }
      if let strayed = d.strayed { throw Self.valueMismatch(expected: text, actual: now, .differs, app: w.app, strayedTo: strayed) }
      throw Self.valueMismatch(expected: text, actual: now)
    }
    /// Keys or a paste went and the field reads as before. A one-line field shows what goes into it, so that is a
    /// miss; a text view or a stepper's field need not, so there it is only not known. The refusal names all that
    /// was sent: what the field held was selected first, unless it read empty (setValue). After typed text
    /// (`afterText`) it also names what a look found: the element the app names as its keyboard focus now, or one it
    /// named while the keys went, which is where the text may be.
    func unseen(pasted: Bool = false, afterText: Bool = false) -> ScreenError {
      var watch = FieldWatch<P.Element>()
      let movedTo = afterText && fieldFocus(e, pid: w.pid, &watch) == .elsewhere ? watch.other.flatMap { platform.info($0) }.map(Self.called) : nil
      let strayedTo = afterText ? d.strayed : nil
      return mirrorsTyping(e, info) ? Self.typedNowhere(pasted: pasted, selectedFirst: selected, app: w.app, movedTo: movedTo, strayedTo: strayedTo)
                                    : Self.keysUnseen(info, pasted: pasted, selectedFirst: selected, app: w.app, movedTo: movedTo, strayedTo: strayedTo)
    }

    if text.isEmpty {
      guard let delete = (try? Keys.parseSequence("delete"))?.first else { return (plain, .ignored) }
      var keys = a; keys.op = .keys; keys.keys = [delete]
      d.selectedForKeys = selected
      try sendEvents(keys, w, element: e, globalPoint: point, start: start, foreground: foreground, d)
      d.selectedForKeys = nil
      if repair { extra["fallback"] = "events" }
      platform.pause(a.settle)
      let verdict = readValue(e, info, wanted: text, since: held, looks: 10)
      if verdict == .ignored { throw unseen() }
      return try settle(verdict, method: plain)
    }

    let movesFocus = text.contains(where: Self.movesFocus)
    // The pasteboard is used where it was before: as the repair of method auto, and in front for the text a `type`
    // there would paste (an address, a letter outside ASCII). Never under event, and never for a request that keeps
    // the pasteboard out of the act (`paste`): the keys below carry the text then.
    let pastes = a.method == .auto || (foreground && text.count > 1 && text.contains(where: { $0 == "@" || !$0.isASCII }))
    // From here until the paste is pressed or the last key has gone, a refusal ends the keyboard way early. What
    // the field held was selected for it and is still selected where nothing reached the field, and the next key
    // there would replace it. So the refusal that ends it names the selection too (Delivery.selectedForKeys), as
    // the ones after the input do.
    d.selectedForKeys = selected
    if pastes, !movesFocus, foreground || (try? checkKeyWindow(w)) != nil {
      try checkCancelled(start, a, foreground)
      // The read of the field once the paste is pressed, taken with the text still on the pasteboard (Runner.paste),
      // and whether the app had answered the press when that read ended without the value in the field.
      var read: ValueVerdict?, pauses = 0, unanswered = false
      d.pasteLook = { [self] answered in
        read = pastedValue(e, info, wanted: text, since: held, pauses: &pauses)
        unanswered = read != .holds && !answered()
        return read == .holds
      }
      if let path = try paste(text, a, w, start: start, foreground: foreground, d) {
        d.selectedForKeys = nil
        d.went()
        extra["fallback"] = "paste"; extra["menu_item"] = path
        // No key follows a paste that was pressed, as for a `type`. One that does not show went to whatever has
        // the keyboard, or nowhere, or shows late, and the caller reads the window before anything more is sent.
        // Nor a repair, where the app had not answered the press: it may paste yet, on top of whatever is written.
        if unanswered { throw Self.unsubmitted(Self.pasteUnanswered(app: w.app, restored: d.restoration == "restored", selectedFirst: selected), a) }
        let verdict = read == .holds ? ValueVerdict.holds : readValue(e, info, wanted: text, since: held, looks: Self.pasteReadLooks - pauses)
        if verdict == .ignored { throw unseen(pasted: true) }
        return try settle(verdict, method: foreground ? plain : "ax_menu", pasted: true)
      }
    }
    // No paste was pressed: the keys carry the text.
    var typed = a; typed.op = .type
    try sendEvents(typed, w, element: e, globalPoint: point, start: start, foreground: foreground, d)
    d.selectedForKeys = nil
    platform.pause(a.settle)
    extra["fallback"] = repair ? "events" : nil
    // A Tab or a Return moves on from the field, so its value says nothing then.
    if movesFocus { return (plain, .unreadable) }
    // The keys replace what the field held, so a field still taking them in holds the start of the text.
    var shown = platform.value(e)
    if let now = shown, let held, Self.sameText(now, held), !Self.sameText(now, text) { shown = waitForChange(e, from: held) }
    _ = try waitForRest(e, now: shown, start: start, a, foreground, app: w.app) {
      TypedReadback.arriving(before: "", typed: text, now: $0, selected: nil)
    }
    let verdict = readValue(e, info, wanted: text, since: held, looks: 10)
    if verdict == .ignored { throw unseen(afterText: true) }
    return try settle(verdict, method: plain)
  }

  /// Honest failure when a text field's readback does not match what was written. Never includes the text itself.
  static func valueMismatch(expected: String, actual: String, maxExpected: Int? = nil) -> ScreenError {
    let expectedCount = maxExpected ?? normalizeLineEnds(expected).count
    let actualCount = normalizeLineEnds(actual).count
    let detail = maxExpected == nil
      ? "the field value did not match expected text (\(actualCount) chars vs \(expectedCount) expected); macOS Text Replacement or input formatting may have altered it"
      : "the field grew by more characters than typed (\(actualCount) chars vs at most \(expectedCount) expected); macOS Text Replacement may have expanded mid-stream"
    var extra: JSON = ["reason": "value_mismatch", "expected_length": expectedCount, "actual_length": actualCount]
    if maxExpected != nil { extra["typed_length"] = normalizeLineEnds(expected).count }
    return ScreenError(.failed, detail, retryable: false, extra: extra)
  }

  // MARK: semantic verbs

  /// Each verb is idempotent: a target already in the wanted state is left alone and reported as no effect. Writes
  /// come first; a press follows only when the write was certainly refused or certainly ignored and the state still
  /// differs, and an uncertain write stops after reading the state back, so nothing is done twice. Where the state
  /// does not read once something was sent, nothing more is sent and the reply is `unknown` with
  /// `reason: state_unknown`.
  /// The reply says `already: true` when there was nothing to do, which tells that apart from a write or a press that
  /// was sent and changed nothing, and carries the state read back: `checked`, `expanded`, `selected` or `visible`.
  /// `scroll_to` always asks the app to scroll, so it has no nothing-to-do case and never says `already`; it reads
  /// `visible` once the element has come into view, or after half a second, and leaves it out where the frames of
  /// the element and its parents cannot say.
  /// An element that does not take the verb is refused with `reason: unsupported_action` and is never retryable:
  /// nothing was done, the same call would be refused again, and the sentence names the way that works. A state that
  /// could not be read is refused before anything is sent with `reason: state_unknown`, and may be sent again.
  /// What comes back is the answer still to be read: the caller waits the settle time first, as it does before it
  /// reads what a press did, and then asks. A page can show a box ticked for a moment after a press and put it back
  /// (one that asks a server first does), so what the verb saw while it waited is not yet the state the element is in.
  /// A verb can send more than one thing: a write and then a press, or up to five steps for a row that will not
  /// open. Each step waits for the app's answer and then up to half a second for the state to show. That is time
  /// in which the person can stop screen control, lock the screen or start using the window, and in which a lease
  /// can run out. So before every step after the first the act asks again what it asked before the first
  /// (holdTheWrite), and what holds an act there holds the rest of the chain. Such a refusal says that an earlier
  /// step was sent and did not show, where one was. It names no state, and the caller reads the element first.
  /// Follows vercel-labs/agent-desktop (Apache-2.0): toggle_state.rs, chain_disclosure_steps.rs, select/, scroll_into_view.rs.
  private func runSemantic(_ verb: Semantic, _ e: P.Element, _ info: NodeInfo, before: AXState?, window w: WindowInfo,
                           _ a: ActRequest, start: Date, foreground: Bool, _ d: Delivery) throws -> () -> (effect: Effect, extra: JSON) {
    let name = verb.rawValue
    /// One step of the verb: something the app is sent. The act's own checks stand for the first. Every later one
    /// comes after the app answered an earlier step and after the looks for its state, so the stop and the lease,
    /// the person's own input and the lock are asked again before it, in the order an act asks them. Where an
    /// earlier step went out, the refusal says so and is not one to send again as it stands: the element may be
    /// in either state. Where every earlier step was refused outright, nothing went. The refusal is then the one
    /// the first step would have got, and may be sent again where that one may: an act says that from what had
    /// left the helper (act), and nothing of this chain has.
    var steps = 0
    let leftBefore = d.left
    func step<T>(_ send: () throws -> T) throws -> T {
      if steps > 0 {
        do {
          try holdTheWrite(start, a, foreground, behind: d.sent
            ? "An earlier step of \(name) was sent before that and the state did not show it, so read the element before sending \(name) again" : nil)
        } catch var held as ScreenError where !d.sent && held.retryable == nil {
          held.retryable = !leftBefore
          throw held
        }
      }
      steps += 1
      return try send()
    }
    func effect() -> Effect { Effect.ax(before: before, after: platform.state(e), targeted: true) }
    /// The element does not take the verb. Only where nothing was done: a write or a press the app accepted and
    /// then ignored was sent, and fails without this reason.
    func unsupported(_ detail: String) -> ScreenError {
      ScreenError(.failed, detail, retryable: false, extra: ["reason": "unsupported_action"])
    }
    /// The state could not be read, so nothing is known about the element and nothing was sent: not the certain
    /// refusal. The same call may be sent again, and the reason says why.
    func unread() -> ScreenError {
      ScreenError(.failed, "the element's state could not be read, so \(name) sent nothing; read the element before retrying",
                  retryable: true, extra: ["reason": "state_unknown"])
    }
    let role = AXTree.shortRole(info.role)
    let hasPress = info.actions.contains("AXPress")
    /// The verdict and the state under `key`, from one read of the element after the verb ran. Where the state did
    /// not read and so nothing says what the verb did, the answer names why: `reason: state_unknown`.
    func readBack(_ key: String, _ state: KeyPath<AXState, Bool?>) -> (effect: Effect, extra: JSON) {
      let after = platform.state(e)
      let effect = Effect.ax(before: before, after: after, targeted: true)
      var extra: JSON = [:]
      if let value = after?[keyPath: state] { extra[key] = value } else if effect == .unknown { extra["reason"] = "state_unknown" }
      return (effect, extra)
    }
    /// Settles an uncertain write by reading back: done if the state is what was wanted, else it fails as uncertain.
    func settle(_ r: AXOutcome, _ reached: () -> Bool) throws -> Bool {
      try refuseDenied(r)
      switch r {
      case .ok, .stillRunning: return true
      case .unsupported: return false
      case .failed(let why):
        if reached() { return true }
        throw ScreenError(.failed, "\(name) failed (\(why)); it may have happened, so read the element before retrying")
      }
    }
    /// A write or a press the app took may show a moment later (a page in a browser takes both in another process):
    /// wait up to half a second before deciding it was ignored.
    func waitFor(_ reached: () -> Bool) -> Bool {
      for _ in 0..<10 { if reached() { return true }; platform.pause(0.05) }
      return reached()
    }
    func pressIfStill(_ reached: () -> Bool, _ target: P.Element, _ targetInfo: NodeInfo?) throws -> Bool {
      if reached() { return true }
      guard targetInfo?.actions.contains("AXPress") == true else { return false }
      try step { try perform(target, "AXPress", d) }
      return true
    }
    /// A press whose result code proves nothing about a disclosure: outline rows and their triangles answer -25205
    /// (graded uncertain) to a press that worked, so the state read back decides. Whether the state was reached; nil
    /// when the press was certainly refused.
    func pressAndJudge(_ target: P.Element, _ reached: () -> Bool) throws -> Bool? {
      d.left = true
      let r = try step { d.went(platform.perform(target, action: "AXPress", timeout: 2)) }
      try refuseDenied(r)
      switch r {
      case .unsupported: return nil
      case .ok, .stillRunning: return waitFor(reached)
      case .failed(let why):
        if waitFor(reached) { return true }
        throw ScreenError(.failed, "\(name) failed (\(why)); it may have happened, so read the element before retrying")
      }
    }
    switch verb {
    case .check, .uncheck:
      guard Self.toggles(info) else {
        throw unsupported("\(name) needs a checkbox, switch or radio button, not \(role)" + (hasPress ? "; press it instead" : ""))
      }
      let want = verb == .check
      let reached = { self.platform.state(e)?.checked == want }
      if before?.checked == want { return { (.noEffect, ["already": true, "checked": want]) } }
      if !want, info.role == "AXRadioButton" { throw unsupported("a radio button is unchecked by checking another") }
      d.left = true
      // Chromium reports AXValue settable on a web tab (AXRadioButton, subrole AXTabButton) and crashes when it is
      // written, so a tab is only ever pressed. Follows vercel-labs/agent-desktop (Apache-2.0), toggle_state_radio.rs.
      let r: AXOutcome? = try info.subrole == "AXTabButton" ? nil : step { d.went(platform.setAttribute(e, "AXValue", .int(want ? 1 : 0))) }
      let wrote = try r.map { try settle($0, reached) } ?? false
      // A box whose value is read-only and that has no press does not take the verb, as an element without
      // AXScrollToVisible does not take scroll_to: nothing was sent, and the same call would be refused again.
      if r?.isNotSettable("AXValue") == true, !info.actions.contains("AXPress"), !reached() {
        throw unsupported("the \(role) refused the value (AXValue is not settable) and has no press; nothing was done. Click it instead")
      }
      // Where the app did not answer the question, nothing is known about the box, and the same call may be sent again.
      if case .unsupported(let why)? = r, r?.isSettableUnknown("AXValue") == true, !info.actions.contains("AXPress"), !reached() {
        throw ScreenError(.failed, "the \(role) was not written (\(why)) and has no press; nothing was done",
                          retryable: true, extra: ["reason": "settable_unknown"])
      }
      // One request, one activation: a press follows a write only where the value read back says the write did
      // nothing. Where no value reads, nothing says so, and what was sent is all that is sent: a press after a write
      // that landed would flip the box back. The answer is then unknown, with the reason.
      let blind = { self.platform.state(e)?.value == nil }
      // A written value some controls ignore (AppKit buttons) is pressed instead, while it still differs.
      if !(wrote && (blind() || waitFor(reached))) {
        guard try pressIfStill(reached, e, info) else {
          if wrote { throw ScreenError(.failed, "the \(AXTree.shortRole(info.role)) ignored the value and has no press") }
          throw unsupported("the \(role) refused the value and has no press; nothing was done. Click it instead")
        }
        if !blind() { _ = waitFor(reached) }   // the press waits like the write: until it shows, or half a second
      }
      return { readBack("checked", \.checked) }
    case .expand, .collapse:
      let want = verb == .expand
      let reached = { self.platform.state(e)?.expanded == want }
      // A page answers "not expanded" for whatever is asked, a checkbox among them, and a press there would be a
      // click. In a page it is a state only of an element that lists AXExpanded, as for the mark on its line.
      let stated = before?.expanded
      let hasState = stated != false || platform.listsAttribute(e, "AXExpanded") || !platform.isInsideWebArea(e)
      guard let now = hasState ? stated : nil else {
        if before == nil { throw unread() }
        throw unsupported("\(role) has no expanded state" + (hasPress ? "; press it instead" : " and no press; aim at the control that opens it instead"))
      }
      if now == want { return { (.noEffect, ["already": true, "expanded": want]) } }
      d.left = true
      // The element's own AXExpand or AXCollapse, then a write of AXDisclosing or AXExpanded (refused unless settable),
      // then a press of the element, then its disclosure triangle: a row's sits in a cell, one level further down.
      // Follows vercel-labs/agent-desktop (Apache-2.0), chain_disclosure_steps.rs.
      var done = false
      var took = false   // the app accepted an action or a write, whatever came of it
      let verbAction = want ? "AXExpand" : "AXCollapse"
      if info.actions.contains(verbAction) {
        let r = try step { d.went(platform.perform(e, action: verbAction, timeout: 2)) }
        try refuseDenied(r)
        switch r {
        case .unsupported: break
        case .ok, .stillRunning: took = true; done = waitFor(reached)
        case .failed(let why):
          done = waitFor(reached)
          if !done { throw ScreenError(.failed, "\(name) failed (\(why)); it may have happened, so read the element before retrying") }
        }
      }
      for attr in ["AXDisclosing", "AXExpanded"] where !done {
        if try settle(step { d.went(platform.setAttribute(e, attr, .bool(want))) }, reached) { took = true; done = waitFor(reached) }
      }
      var pressed = false   // a press went through without changing the state: reported as no effect
      if !done, !reached(), info.actions.contains("AXPress") {
        if let r = try pressAndJudge(e, reached) { done = r; pressed = true }
      }
      if !done, !reached() {
        let isTriangle = { (x: P.Element) in self.platform.info(x)?.role == "AXDisclosureTriangle" }
        let kids = platform.children(e).prefix(8)
        let triangle = kids.first(where: isTriangle) ?? kids.lazy.compactMap { self.platform.children($0).prefix(8).first(where: isTriangle) }.first
        if let triangle, let ti = platform.info(triangle), ti.enabled, ti.actions.contains("AXPress") {
          if let r = try pressAndJudge(triangle, reached) { done = r; pressed = true }
        }
      }
      if !done, !reached(), !pressed {
        let detail = "\(role) cannot be \(want ? "expanded" : "collapsed")"
        if took { throw ScreenError(.failed, detail) }
        throw unsupported("\(detail) through accessibility; nothing was done. Click the control that \(want ? "opens" : "closes") it instead")
      }
      return { readBack("expanded", \.expanded) }
    case .select:
      let parentEl = platform.parent(e)
      let row = (info.role == "AXCell" && parentEl.flatMap { platform.info($0)?.role } == "AXRow") ? parentEl : nil
      let rowBefore = row.flatMap { platform.state($0) }
      // A page answers "not selected" for whatever is asked, a plain button and a checkbox among them, and a press
      // there would be a click. In a page it is a state only of a role that a page lets be selected.
      let hasState = before?.selected != false || Self.selectsInAPage(info) || !platform.isInsideWebArea(e)
      // A tab or a radio button with no AXSelected says which one is chosen by its value.
      let byValue = info.role == "AXRadioButton" && before?.selected == nil
      let own = { (s: AXState?) -> Bool? in (hasState ? s?.selected : nil) ?? (byValue ? s?.checked : nil) }
      // Nothing says whether it is selected: a press would be a click, not a selection, and nothing could be read back.
      guard own(before) != nil || rowBefore?.selected != nil else {
        if before == nil || (row != nil && rowBefore == nil) { throw unread() }
        // What takes the selection instead: the row the element sits in where that row has a selected state (a label
        // has no press, and a press on a link would follow it), else its own press.
        var up = parentEl, inRow = false
        for _ in 0..<4 where !inRow {
          guard let p = up else { break }
          inRow = platform.box(p)?.role == "AXRow" && platform.state(p)?.selected != nil
          up = platform.parent(p)
        }
        throw unsupported("\(role) has no selected state" + (inRow ? "; select the row it is in instead" : hasPress ? "; press it instead"
          : " and no press; aim at the row or the control it belongs to instead"))
      }
      let reached = { own(self.platform.state(e)) == true || (row.map { self.platform.state($0)?.selected == true } ?? false) }
      if own(before) == true || rowBefore?.selected == true { return { (.noEffect, ["already": true, "selected": true]) } }
      d.left = true
      var done = false
      var took = false   // the app accepted a write, whatever came of it
      var selectedViaRow = false
      func wrote(_ r: AXOutcome) throws -> Bool {
        // A write the app answered and did not show at once went all the same, and may show a moment later.
        guard try r.wasAnswered || settle(r, reached) else { return false }
        took = true
        return waitFor(reached)
      }
      if let row {
        // AppKit NSOutlineView/NSTableView selection lives on the enclosing AXRow, not the AXCell.
        done = try wrote(step { d.went(platform.setAttribute(row, "AXSelected", .bool(true))) })
        if done { selectedViaRow = true }
      }
      if !done { done = try wrote(step { d.went(platform.setAttribute(e, "AXSelected", .bool(true))) }) }
      if !done, let parent = parentEl { done = try wrote(step { d.went(platform.selectChild(e, in: parent)) }) }
      if !done {
        guard try pressIfStill(reached, e, info) else {
          let detail = "\(role) cannot be selected"
          if took { throw ScreenError(.failed, detail) }
          throw unsupported("\(detail) through accessibility; nothing was done. Click it instead")
        }
        _ = waitFor(reached)
      }
      let viaRow = selectedViaRow
      // Selected when the element or its row says so.
      return {
        var extra: JSON = [:]
        if reached() { extra["selected"] = true }
        else if let still = own(self.platform.state(e)) ?? row.flatMap({ self.platform.state($0)?.selected }) { extra["selected"] = still }
        var moved = effect()
        if let row, viaRow || (before?.selected == nil && self.platform.state(e)?.selected == nil) {
          moved = Effect.ax(before: rowBefore, after: self.platform.state(row), targeted: true)
        }
        if extra["selected"] == nil, moved == .unknown { extra["reason"] = "state_unknown" }   // nothing read back
        return (moved, extra)
      }
    case .clear:
      if !info.secure, before?.value == "" { return { (.noEffect, ["already": true]) } }
      d.left = true
      let r = d.went(platform.setAttribute(e, "AXValue", .string("")))
      // A value that is read-only, or one the app did not answer for, says so with its reason.
      if r.isNotSettable("AXValue") || r.isSettableUnknown("AXValue") { try write(r, "the value") }
      if info.secure { try write(r, "the value"); return { (.unknown, [:]) } }   // never read back
      let emptied = { self.platform.state(e)?.value == "" }
      guard try settle(r, emptied) else {
        throw unsupported("the element refused the value; nothing was written. Where it takes typing, select its text and type over it instead")
      }
      // No value reads back: nothing to wait for, and the answer says why it is unknown.
      if platform.state(e)?.value == nil { return { (.unknown, ["reason": "state_unknown"]) } }
      _ = waitFor(emptied)
      return { (effect(), [:]) }
    case .choose:
      // run() sends choose to runChoose, which needs the request's text and method.
      throw ScreenError(.badRequest, "choose needs text: the option to choose, as the list writes it")
    case .scrollTo:
      guard info.actions.contains("AXScrollToVisible") else {
        throw unsupported("\(AXTree.shortRole(info.role)) cannot scroll itself into view (no AXScrollToVisible); scroll its container instead")
      }
      let frame = info.frame
      /// The element's frame now, and whether it is in view, by the test a read lists it with (`AXTree.inView`): out
      /// of view where it misses the window or a scroll area above it, so a row its list hides is not in view, and
      /// nil where the frames cannot say.
      func look() -> (frame: CGRect?, visible: Bool?) {
        guard let f = platform.box(e)?.frame else { return (nil, nil) }
        return (f, AXTree.inView(f, viewport: platform.window(w.id)?.frame ?? w.frame, above: parents(of: e)))
      }
      // Always sent, also to an element that reads in view: a frame read before the action may be an old one (a page
      // in a browser moves a moment after it answers), and asking again costs an element in view nothing.
      d.left = true
      try check(d.went(platform.perform(e, action: "AXScrollToVisible", timeout: 2)), "AXScrollToVisible")
      // The scroll may show a moment later: until the element is seen in view, wait up to half a second for it.
      var now: (frame: CGRect?, visible: Bool?) = (nil, nil)
      _ = waitFor { now = look(); return now.visible == true }
      let moved: Effect = (frame == nil || now.frame == nil) ? .unknown : (frame == now.frame ? .noEffect : .changed)
      // Never `already`: the app was asked. `visible` is left out where the frames could not say. What the frames
      // said when the element came into view stands: a scroll shows where it went, and has no state to put back.
      let seen: JSON = now.visible.map { ["visible": $0] } ?? [:]
      return { (moved, seen) }
    }
  }

  /// Whether an element is out of view, by the test a read marks a line `offscreen` by (`AXTree.inView`): its frame
  /// misses the window or a scroll area above it, so a row its list has scrolled away is out of view though it lies
  /// inside the window's frame. One answer for the person asked to approve an act, who cannot look at what it goes
  /// to (`offscreen` in the facts), and for the act itself, which sends no pointer event at such an element: the
  /// event would land on whatever is drawn in its place. False where the frames cannot say, as a read lists such
  /// an element. Nil for a menu bar or a menu, which are not in the window.
  func outOfView(_ e: P.Element, role: String, frame: CGRect?, in w: WindowInfo, until: Date? = nil) -> Bool? {
    Self.outOfView(role: role, frame: frame, in: w, above: parents(of: e, until: until))
  }
  func outOfView(_ e: P.Element, _ info: NodeInfo, in w: WindowInfo, until: Date? = nil) -> Bool? {
    outOfView(e, role: info.role, frame: info.frame, in: w, until: until)
  }
  /// The same answer from parents that were read already, nearest first.
  static func outOfView<S: Sequence>(role: String, frame: CGRect?, in w: WindowInfo, above: S) -> Bool? where S.Element == AXTree.Above {
    if menuRoles.contains(role) { return nil }
    return AXTree.inView(frame, viewport: w.frame, above: above) == false
  }

  /// Where a pointer event at an element goes, and whether the element is out of view (outOfView), from one read
  /// of its parents up to what it is shown in: the window, a sheet, a popover or a menu, where `AXTree.inView`
  /// ends its walk too.
  ///
  /// The event goes to the middle of the element's frame, as ever, where that shows. Where the window's edge or a
  /// scroll area above the element hides the middle, it goes to the middle of the part that shows, as a scroll by
  /// ref is aimed (scrollPoint): an event at the hidden middle would land on whatever is drawn there. So a click
  /// whose point shows keeps that point. Where no part shows the frame's middle stands, and the event is refused
  /// for it: as out of view, or as a point outside the window.
  func pointerAim(_ e: P.Element, _ info: NodeInfo, frame: CGRect, in w: WindowInfo) -> (point: CGPoint, away: Bool) {
    var above: [AXTree.Above] = []
    for parent in parents(of: e).prefix(64) {
      above.append(parent)
      if let role = parent.role, role == "AXWindow" || role == "AXApplication" || AXTree.surfaceRoles.contains(role) { break }
    }
    let away = Self.outOfView(role: info.role, frame: frame, in: w, above: above) == true
    let middle = WindowSpace.center(frame)
    var part = frame.intersection(w.frame)
    for parent in above where parent.role == "AXScrollArea" {
      if let shows = parent.frame { part = part.intersection(shows) }
    }
    return (part.isEmpty || part.contains(middle) ? middle : WindowSpace.center(part), away)
  }

  /// What a refusal says of an element that is out of view where a pointer event was to go to it: that none was
  /// sent, and the scroll that brings it into view. `what` names the element. `delivered` is what was sent before
  /// and changed nothing, when anything was: the sentence then begins with it and says that no pointer event
  /// followed, never that nothing was sent, and that the window is read before more is sent.
  static func outOfViewWords(_ what: String, _ info: NodeInfo, after delivered: String? = nil) -> String {
    let scroll = info.actions.contains("AXScrollToVisible")
      ? "the action scroll_to on its ref, or a scroll of what holds it"
      : "a scroll of what holds it, since it has no scroll_to of its own (no AXScrollToVisible)"
    let why = "\(what) is out of view: a pointer event would go to whatever is drawn in its place"
    guard let delivered else { return "\(why), so none was sent. Scroll it into view first: \(scroll)" }
    return "\(delivered) \(what) is out of view, so no pointer event followed: it would go to whatever is drawn in its place, in the background or in front. "
      + "Read the window before sending more. A pointer click needs it in view: \(scroll)"
  }

  /// The refusal of a pointer event at an element that is out of view: nothing was sent, as nothing is to a point
  /// outside the window, and the same call would be refused again until the element shows. `unpressed` is what
  /// accessibility answered first, where it was asked and certainly did nothing.
  static func outOfViewRefusal(_ what: String, _ info: NodeInfo, after unpressed: String? = nil) -> ScreenError {
    ScreenError(.badRequest, (unpressed.map { "\($0), and " } ?? "") + outOfViewWords(what, info), retryable: false, extra: ["reason": "offscreen"])
  }

  /// A ref with its role and name for a refusal: `e12 (button "Berth 40")`. A password field goes unnamed, as in a
  /// reply.
  static func refNamed(_ ref: String, _ i: NodeInfo) -> String {
    "\(ref) (\(i.secure ? AXTree.shortRole(i.role) : named(i)))"
  }

  /// An element's parents, nearest first, each read as it is asked for: the walk up them for `AXTree.inView` stops
  /// at the window, so nothing above it costs a round trip. Past `until` no more are read, and the test then says
  /// what it can of the ones it has.
  func parents(of e: P.Element, until: Date? = nil, now: @escaping () -> Date = Date.init) -> AnySequence<AXTree.Above> {
    var x = e
    return AnySequence(AnyIterator { [platform] in
      if let until, now() >= until { return nil }
      guard let p = platform.parent(x) else { return nil }
      x = p
      guard let b = platform.box(p) else { return AXTree.Above(role: nil, frame: nil) }
      return AXTree.Above(role: b.role, frame: b.frame)
    })
  }

  /// choose is for a dropdown: one of OptionControl's roles, or a text field that names a list of its own or says
  /// whether it is expanded. On anything else a press, a focus or a click would be that control's own command (a
  /// button's action, a checkbox ticked, a link followed), so it is refused with the role that was found, and
  /// nothing is sent.
  private func refuseUnlessItHoldsOptions(_ e: P.Element, _ info: NodeInfo, _ target: Target?) throws {
    if info.secure {
      throw ScreenError(.failed, "choose does not act on a password field; nothing was done", retryable: false, extra: ["reason": "secure_field"])
    }
    if OptionControl.roles.contains(info.role) { return }
    if OptionControl.fieldRoles.contains(info.role) {
      if platform.state(e)?.expanded != nil { return }
      if platform.linkedElements(e).contains(where: { OptionControl.listRoles.contains(self.platform.info($0)?.role ?? "") }) { return }
    }
    var what = "the target"
    if case let .ref(r)? = target { what = r }
    let name = info.label.isEmpty ? "" : " \"\(AXTree.clean(info.label, 40))\""
    throw ScreenError(.badRequest, "choose acts on a control that holds options: \(OptionControl.named). \(what) is a \(AXTree.shortRole(info.role))\(name); nothing was sent",
                      retryable: false, extra: ["reason": "not_a_dropdown", "role": info.role])
  }

  /// What may lie over an element at a point and still leave a click there to the element: its text, its picture,
  /// a cell or a group that only lays it out.
  private static var passiveRoles: Set<String> { ["AXStaticText", "AXImage", "AXCell", "AXGroup", "AXLayoutArea", "AXUnknown"] }

  /// `choose`: brings a dropdown to the option `a.text` names. The match rule and the flow are OptionFlow's; this lends
  /// the driver the runner's guards and senders. Method ax sends no key and no pointer event; method foreground has
  /// the window in front already and may open a menu, which takes the keyboard. Returns the reply's fields, whether
  /// events were sent, and whether a menu it put up is closed again (nil when none opened).
  private func runChoose(_ a: ActRequest, _ e: P.Element, _ info: NodeInfo, window w: WindowInfo, start: Date, foreground: Bool, attachedDialog: UInt32? = nil, _ d: Delivery)
      throws -> (effect: Effect, extra: JSON, sentEvents: Bool, menuReleased: Bool?) {
    let want = try OptionFlow.wanted(a.text)
    let events = a.method != .ax && attachedDialog == nil
    /// Keys as their own acts, through the same guards. They go to whatever holds the keyboard in the window, so
    /// they are sent as keys with no target are: the sender then refuses text where a password field has the
    /// focus. An Escape is no text to the sender, so the driver asks that itself before it sends one. The counts
    /// of a type or keys act are not this verb's to report: its reply says how the option was chosen. `went` is
    /// called where a key of a typed text went down, whether the rest followed it or was refused.
    func send(_ edit: (inout ActRequest) throws -> Void, went: () -> Void = {}) throws {
      if let dialogWindow = attachedDialog {
        throw attachedDialogPointerRefusal(dialogWindow: dialogWindow, host: w)
      }
      var c = a
      c.target = nil; c.mods = []; c.confirm = false
      try edit(&c)
      let typed = d.typed, combos = d.combosSent
      defer {
        if d.typed > typed { went() }
        d.typed = typed; d.combosSent = combos
      }
      _ = try sendEvents(c, w, element: nil, globalPoint: nil, start: start, foreground: foreground, d, looksDecide: false)
    }
    let hooks = AXOptionDriver<P>.Hooks(
      willSend: { try self.checkCancelled(start, a, foreground) },
      didSend: { d.went() },
      refuseDenied: { try self.refuseDenied($0) },
      keysReach: {
        if let dialogWindow = attachedDialog {
          throw self.attachedDialogPointerRefusal(dialogWindow: dialogWindow, host: w)
        }
        guard events else {
          throw ScreenError(.failed, "method ax sends no keys, so nothing was typed into the control. Send choose again without method ax",
                            retryable: false, extra: ["reason": "unsupported_action"])
        }
        if !foreground {
          // Keys in the background go to the app's key window. Where that is another window, or the app names
          // none, nothing is typed, and the refusal says so in a word and names the way that works: with the
          // window in front the keys reach it. A window in front that holds the keyboard keeps its own sentence.
          do { return try self.checkKeyWindow(w) } catch var refused as ScreenError {
            if refused.extra["reason"] == nil { refused.extra["reason"] = "key_window" }
            guard refused.code == .needsForeground, refused.extra["blocked_by"] == nil else { throw refused }
            throw ScreenError(.needsForeground, "keys sent in the background would not be sure to reach window \(w.id): \(w.app)'s keyboard focus is in another window, or it names none. "
                              + "So nothing was typed into the control. Send choose again with method foreground", extra: refused.extra)
          }
        }
        if w.systemChrome { return }
        let owner = w.bundle == Stacking.openSavePanelBundle ? self.platform.keyboardFocusPid() : self.platform.focusedPid()
        // Another window of the app that the app names as its key window, or, where it names none, a dialog of the
        // app in front of this one (keysElsewhere): the refusal names the window that has the keys where it stands
        // in front of this one (keysWentTo).
        let elsewhere = owner == w.pid ? self.keysElsewhere(w) : nil
        guard owner == w.pid, elsewhere?.keyWindow == nil, elsewhere?.dialog == nil else {
          throw ScreenError(.failed, "keyboard focus left window \(w.id) during input, so no more keys were sent", extra: Self.focusChanged(by: self.keysWentTo(w, elsewhere)))
        }
      },
      type: { text, went in try send({ $0.op = .type; $0.text = text }, went: went) },
      key: { name in
        let combo = try Keys.parseCombo(name)
        try send { $0.op = .keys; $0.keys = [combo] }
      },
      click: { target, p in
        guard events, self.inWindow(p, w) else { return false }
        // Nor at one that is out of view, the control or an option of its list.
        if let box = self.platform.box(target), self.outOfView(target, role: box.role, frame: box.frame, in: w) == true { return false }
        // Whatever is under the point takes the click: never a password field, and only the element meant. What
        // lies over it there is hit first, so it may only be the element's own text or picture: a button, a radio
        // button or a field inside it would take the click for itself.
        let under = self.platform.pickCandidates(pid: w.pid, at: p).filter { $0.window == nil || $0.window == w.id }
        try self.refuseSecure(under.map(\.info))
        guard let at = under.firstIndex(where: { $0.element == target }) else { return false }
        guard under[..<at].allSatisfy({ Self.passiveRoles.contains($0.info.role) }) else { return false }
        var c = a
        c.op = .click; c.button = .left; c.count = 1; c.mods = []; c.confirm = false
        try self.sendPointer(c, w, p, start: start, foreground: foreground, d)
        return true
      })
    let driver = AXOptionDriver(platform: platform, window: w, element: e, info: info, want: want, foreground: foreground, hooks: hooks)
    do {
      // A host that approved this text approved one option: only an option that is the text is chosen.
      let out = try OptionFlow.run(driver, want: want, exact: a.expectedFacts != nil)
      var said = out.json
      // By which tie the list the option was read from is the control's, in the driver's own word.
      if let tie = driver.tie { said["list"] = tie }
      // What an option that was not pressed rests on, where that is its row reading selected.
      if out.delivery == "none", let rests = driver.restsOn { said["rests_on"] = rests }
      return (out.effect, said, driver.sentEvents, driver.menuReleased)
    } catch var refused as ScreenError {
      // A menu this call put up held the keyboard, also when the option was not there.
      if let released = driver.menuReleased {
        refused.extra["took_focus"] = true
        if !foreground, !released { refused.extra["focus_restored"] = false }
      }
      throw refused
    }
  }

  static func toggles(_ i: NodeInfo) -> Bool {
    ["AXCheckBox", "AXRadioButton", "AXSwitch", "AXDisclosureTriangle"].contains(i.role) || i.subrole == "AXSwitch" || i.subrole == "AXToggle"
  }

  /// Whether a page lets an element of this role be selected: a tab or a radio button, a row, a cell, an option of
  /// a list (a page's option is static text) or a menu item. A button, a checkbox, a link or a field is not.
  static func selectsInAPage(_ i: NodeInfo) -> Bool {
    ["AXRadioButton", "AXRow", "AXCell", "AXStaticText"].contains(i.role) || i.role.hasPrefix("AXMenuItem")
  }

  /// What an act read about its window before a wait does not stand after it. The stop, the lease and the user's own
  /// input, the lock, the window and whether its app is hidden, the generation and the owner the caller expects are
  /// looked at again. Answers the window as it is now.
  private func afterWait(_ a: ActRequest, _ w: WindowInfo, _ start: Date, _ foreground: Bool) throws -> WindowInfo {
    try checkCancelled(start, a, foreground)
    guard let fresh = platform.window(a.window), fresh.pid == w.pid else { throw ScreenError(.noWindow, "window \(a.window) is gone") }
    if fresh.minimized { throw ScreenError(.minimized, "window \(a.window) is minimized; restore it first") }
    if platform.isHidden(bundle: fresh.bundle) { throw ScreenError(.hiddenApp, "\(fresh.app) is hidden from agents") }
    let genNow = refs.observe(a.window, size: fresh.frame.size).generation
    if let g = a.generation, g != genNow {
      throw ScreenError(.staleGeneration, "window \(a.window) is at generation \(genNow), not \(g); look again")
    }
    if let expected = a.expectedFacts {
      guard expected["pid"] as? Int == Int(fresh.pid), expected["bundle"] as? String == fresh.bundle else {
        throw ScreenError(.staleGeneration, "window owner changed")
      }
    }
    return fresh
  }

  /// Asked before the keys, the pointer events, the pastes and the menu commands of an act, before its confirm and
  /// by a `choose` before each thing it sends, and again after a wait inside the act (afterWait, holdTheWrite): the
  /// stop and the lease, the person's own input, and the lock. The lock is asked here with the others, and not only
  /// as the act begins. An act can last seconds after that (the settle time before a confirm, the looks before a
  /// paste, a text of many keys), and a screen that locks in that time gets nothing more: with method foreground
  /// the keys of an act go where the keys of the keyboard go, and not to a window. The refusal says what went
  /// before it as a stop there does (`input_sent`, the counts of keys). The look costs a read of a flag the helper
  /// keeps (Platform.isLocked): nothing is asked of the app or of the system.
  private func checkCancelled(_ start: Date, _ a: ActRequest, _ foreground: Bool) throws {
    // Foreground acts normally carry the window lease. Its survival alone says nothing about the pointer lease.
    // An act that may bring its app forward (`borrow_focus`) is asked as one in front, whichever of its ways is
    // next: the person who started typing somewhere else must not have an app come forward over it.
    let frontInput = foreground || a.borrowFocus
    _ = try leases.check(lease: a.lease, window: a.window, foreground: frontInput, now: now())
    if leases.userInputSince(start, window: a.window, foreground: frontInput) {
      throw ScreenError(.userActive, "The user started using the window. Action cancelled. Check again in a few seconds")
    }
    if platform.isLocked() { throw ScreenError(.locked, "the screen is locked or asleep") }
  }

  /// What a refusal between a press for a page's focus and the first write says the act has left behind.
  static var pressedNotWritten: String { "The field was pressed for the page's focus before that, so that focus may now be on it, and nothing was written to it" }
  /// And one after a selection that the app answered and did not show: no text went through it, and the write went.
  static var selectionNotShown: String { "A write of the field's selection went before that and the field did not show it, so read the field before sending the value again" }
  /// And one between two ways of writing a value: the way before it went, and the field did not show the value.
  static var writtenNotShown: String { "A write of the value went before that and the field did not show it, so read the field before sending the value again" }
  /// And one before the write that repairs what keys or a paste left in a field: they went, and the field holds
  /// other text than the one sent. It stays as it reads.
  static func sentNotRepaired(pasted: Bool) -> String {
    "\(pasted ? "A paste" : "Keys") of this act went before that and the field holds other text than the one sent; it was left as it is, so read the field before sending anything again"
  }

  /// The refusal of a value that the control does not take, where an earlier way of the same act went before it
  /// (`went`: writtenNotShown, selectionNotShown). The sentence for such a value says that nothing was written.
  /// That is true of the value and not of the act, and a caller reads it as a promise. So the clause gives way to
  /// what went, and everything else stays: the code, the reason, the flag, and the way on that the sentence names
  /// after it. A refusal that has no such clause keeps its words and says what went after them.
  static func refusedAfter(_ went: String, _ refused: ScreenError) -> ScreenError {
    var detail = refused.detail
    if let clause = detail.range(of: "; nothing was written") {
      detail.replaceSubrange(clause, with: ". \(went)")
    } else {
      detail += ". \(went)"
    }
    return ScreenError(refused.code, detail, retryable: refused.retryable, extra: refused.extra)
  }

  /// Asked before a write that follows a wait inside one act. A press that moves a page's focus and the looks at
  /// what took it can take seconds, and so can the looks between two ways of writing a value: time in which the
  /// person can stop screen control, lock the screen or start using the window, and in which a lease can run out.
  /// So the stop and the lease, the person's own input and the lock are asked again there, as they are before
  /// every key. `behind` is what the act did before that, for the refusal to say; such a refusal is not one to
  /// send again as it stands.
  private func holdTheWrite(_ start: Date, _ a: ActRequest, _ foreground: Bool, behind: String?) throws {
    do {
      try checkCancelled(start, a, foreground)
    } catch let held as ScreenError {
      guard let behind else { throw held }
      throw ScreenError(held.code, held.detail + ". " + behind, retryable: false, extra: held.extra)
    }
  }

  /// Asked before the one write that repairs what keys or a paste left in a field: the whole text, through the
  /// field's selection (the read-back of a `type`, and the keyboard way of a set_value). That write follows the
  /// settle time and the looks at the field, so `holdTheWrite` is asked before it as before any other write that
  /// follows a wait. The person's own key in the field is one of the things it asks for, and the one that matters
  /// most here: such a key makes the field read as other text, just as a key that was dropped does, and the repair
  /// would write over it. The two are told apart by the input tap: the keys an act sends carry the helper's mark
  /// and are not counted there, so a key it saw in this window since the act began is the person's. The repair is
  /// refused then, and the field stays as the person left it. Where no tap runs, nothing tells them apart.
  /// Always true, so that it can stand in a list of conditions after the ones that decide whether a repair goes.
  private func theRepairMayGo(_ start: Date, _ a: ActRequest, _ foreground: Bool, pasted: Bool = false) throws -> Bool {
    try holdTheWrite(start, a, foreground, behind: Self.sentNotRepaired(pasted: pasted))
    return true
  }

  private func post(_ e: InputEvent, _ w: WindowInfo, _ start: Date, _ a: ActRequest, foreground: Bool, _ d: Delivery) throws {
    try checkCancelled(start, a, foreground)
    // Recheck after the move primer, immediately before button down. A prompt can disappear or be covered
    // while the first click settles. No activation or raise can make this point safe again.
    if a.method == .hid, case .mouse(_, _, let p, _, _, _) = e {
      let top = platform.pointerWindow(at: p)
      guard top?.id == w.id, top?.pid == w.pid, top?.frame == w.frame, top?.bundle == w.bundle else {
        var extra: JSON = ["reason": "point_obstructed"]
        if let b = platform.blockers(w).first(where: { $0.window.id == top?.id }) { extra["blocked_by"] = b.json }
        throw ScreenError(.failed, "the window moved, closed or is covered at the click point", retryable: false, extra: extra)
      }
    }
    // A pointer that moves with no button held presses nothing. It leads a click as a focus leads keys, so the act
    // has begun with it and no input has gone.
    if case .mouse(.move, _, _, _, _, _) = e { d.left = true } else { d.went() }
    platform.post(e, pid: w.pid, window: w, foreground: foreground)
  }

  /// Tab and Return move focus on, perhaps into a password field.
  static func movesFocus(_ ch: Character) -> Bool { ch == "\t" || ch == "\n" || ch == "\r" || ch == "\r\n" }

  /// Gets the keyboard to an element that keys or text name where `type` does not confirm the focus itself
  /// (confirmsFocus): keys aimed at a ref, text for a row, a page or a canvas, text for a password field. In front
  /// as behind the keys go only on the app's own word for where its keyboard is, and never on the answer of the
  /// focus write alone: an app can answer that write with ok and leave its keyboard where it was, and the keys
  /// would then go there with the element's name on them.
  ///
  /// A row, a cell or an item that is selected in the table, outline or list the app has its keyboard on gets its
  /// keys with nothing written: that container is where the app sends keys for it (selectionHold). For anything
  /// else the focus is written as before (focusForKeys, which refuses for an element that refuses the write and
  /// writes nothing into a WebKit page that is behind), and the app is then asked which element has its keyboard,
  /// for up to 0.3 s where the write has not shown yet. The keys go when it names the element, something the
  /// element owns or something inside it (FieldFocus.onField). Inside it, text is held to the rule for text with no
  /// target: none goes into a password field that was not named. In every other case no key is sent
  /// (keyboardNotTaken, notSelected). An app that did not answer has refused nothing: that is keyboardUnread.
  private func keyboardTo(_ e: P.Element, _ info: NodeInfo?, _ a: ActRequest, _ w: WindowInfo, start: Date, foreground: Bool,
                          _ d: Delivery, _ extra: inout JSON) throws {
    func selected(_ hold: SelectionHold) throws -> Bool {
      if case .unread(let container) = hold { throw Self.keyboardUnread(w, info, selectionIn: container) }
      return hold == .selected
    }
    let before = selectionHold(of: e, pid: w.pid)
    if try selected(before) { return }
    do {
      try focusForKeys(a, w, e, info, start: start, foreground: foreground, d, &extra)
    } catch let refused as ScreenError where refused.extra["reason"] as? String == "focus_refused" {
      // The element refused the write, as a row does. Where its table has the keyboard, the way on is to select it.
      if case .notSelected(let container) = before { throw Self.notSelected(w, info, in: container) }
      throw refused
    }
    var watch = FieldWatch<P.Element>()
    var focus = fieldFocus(e, pid: w.pid, &watch), looks = 6, unanswered = 0
    // A focus write can take a moment to show. An app that does not answer is asked once more and no further: a
    // read that times out takes seconds.
    while focus != .onField, looks > 0 {
      if focus == .unread {
        unanswered += 1
        if unanswered > 1 { break }
      }
      platform.pause(0.05)
      focus = fieldFocus(e, pid: w.pid, &watch)
      looks -= 1
    }
    switch focus {
    case .onField:
      let text = a.op == .type || a.keys.contains(where: Keys.isTextKey)
      if text, info?.secure != true, platform.isFocusedSecure(pid: w.pid) { throw secureFocus(d) }
    case .unread:
      throw Self.keyboardUnread(w, info)
    case .elsewhere, .around, .nothing:
      let after = selectionHold(of: e, pid: w.pid)
      if try selected(after) { return }
      if case .notSelected(let container) = after { throw Self.notSelected(w, info, in: container) }
      let named = platform.focusedElement(pid: w.pid).flatMap { platform.info($0) }.map(Self.called)
      throw Self.keyboardNotTaken(a, w, info, focus, names: named)
    }
  }

  /// Typing stopped because keyboard focus is in a password field. The text is never repeated, and the same call
  /// would stop again, so it is not retryable: typing goes into a password field only when the field is named.
  /// `strays` is given where the field took the keyboard while the text went, at a look between two characters:
  /// so many characters were typed since the keyboard was last seen outside a password field, and up to that many
  /// are in it. That is one at least, since a look comes after a character, and eight at most. The sentence says
  /// so and sends the caller to the window, since what is in a password field cannot be read back.
  private func secureFocus(_ d: Delivery, strays: Int? = nil) -> ScreenError {
    guard let strays else {
      return ScreenError(.failed, "keyboard focus is in a password field, so typing stopped" + (d.typed > 0 ? " after \(d.typed) characters" : "")
                           + "; nothing more was typed. Name the field you mean by its ref to type into it",
                         retryable: false, extra: ["reason": "secure_field"])
    }
    let there = strays <= 1 ? "the last one may be in that field" : "the last \(strays) or fewer may be in that field"
    return ScreenError(.failed, "keyboard focus went into a password field while the text was typed, so typing stopped after \(d.typed) characters; "
                         + "\(there), and nothing more was typed. Read the window before sending anything more",
                       retryable: false, extra: ["reason": "secure_field"])
  }

  /// Returns, for keys, the menu item each combination pressed (nil for one sent as events).
  /// `looksDecide` is false for the keys a `choose` sends for itself, which keep the looks they had: a look that
  /// was not answered holds none of them, and they name nothing in the reply.
  @discardableResult
  private func sendEvents(_ a: ActRequest, _ w: WindowInfo, element: P.Element?, globalPoint: CGPoint?, start: Date, foreground: Bool, _ d: Delivery,
                          looksDecide: Bool = true) throws -> [String?] {
    var menuItems: [String?] = []
    // A cell commit or shortcut can open a sibling editor, close the target or switch apps. Never re-activate
    // mid-sequence. Keep the same foreground allowance for apps that cannot identify their key window.
    func checkContinuation() throws {
      if platform.isLocked() { throw ScreenError(.locked, "the screen is locked or asleep") }
      if !foreground {
        // A look the app does not answer is not a keyboard that moved. It is told apart in the check, which gives
        // this answer in place of the one that would report both as the window having lost the keyboard. A dialog
        // of the app in front of the window is asked for before either: it has the keys whatever the app answers.
        try checkKeyWindow(w, unanswered: { Self.lookUnanswered(w, d) }); return
      }
      if w.systemChrome { return }
      let owner = w.bundle == Stacking.openSavePanelBundle ? platform.keyboardFocusPid() : platform.focusedPid()
      guard let owner else { throw Self.lookUnanswered(w, d) }
      // Another window of the app that the app names as its key window, or, where it names none, a dialog of the
      // app that has come in front of this one since the keys began (keysElsewhere): the refusal names the window
      // that has the keys where it stands in front of this one (keysWentTo), as the look behind does.
      let elsewhere = owner == w.pid ? keysElsewhere(w) : nil
      guard owner == w.pid, elsewhere?.keyWindow == nil, elsewhere?.dialog == nil else {
        throw ScreenError(.failed, "keyboard focus left window \(w.id) during input, so the remaining keys were not sent",
                          extra: Self.focusChanged(by: keysWentTo(w, elsewhere)))
      }
    }
    switch a.op {
    case .press, .click, .drag, .scroll:
      guard let p = globalPoint else { throw ScreenError(.badRequest, "no point for \(a.op.rawValue)") }
      try sendPointer(a, w, p, start: start, foreground: foreground, d)
    case .type:
      if !foreground { try checkKeyWindow(w) }
      // No text goes while the Apple menu is open or has the keyboard, where the keys would walk it
      // (holdKeysForAppleMenu): asked before the first character, and again at every look after it.
      try holdKeysForAppleMenu(w, foreground: foreground, combo: nil, d)
      // Typing into wherever the app's focus is, rather than a named field, never starts in a password field.
      if element == nil, platform.isFocusedSecure(pid: w.pid) { throw secureFocus(d) }
      // A password field that was named by its ref takes the whole of its text. For any other target the looks
      // below also ask whether the keyboard is in a password field by now: a page can move it there as a key
      // arrives, and the rest of the text would follow it. `clear` is how many characters had gone when the
      // keyboard was last seen outside one, so the refusal can say how many may be in it.
      let intoPassword = element.map { platform.info($0)?.secure == true || platform.state($0)?.secure == true } ?? false
      var clear = d.typed
      var moved = false
      let last = (a.text ?? "").count - 1
      for (i, ch) in (a.text ?? "").enumerated() {
        // Every few characters too: a dialog that opens midway takes the keyboard without a Tab or Return.
        if TypingWatch.looks(before: i, afterFocusMove: moved) {
          try checkContinuation()
          // A Tab or a Return was asked about as it went, below.
          if !intoPassword, !moved {
            if platform.isFocusedSecure(pid: w.pid) { throw secureFocus(d, strays: d.typed - clear) }
            clear = d.typed
          }
          // The same look asks which element has the keyboard, where a text field was named. Nothing stops on the
          // answer, since an app can name a popup of the field's for a moment while the keys still reach the
          // field. It is kept for the read-back, which repairs nothing once another element was named.
          if d.strayed == nil { d.strayed = d.look?() }
          // And whether the Apple menu has taken the keyboard since the look before.
          try holdKeysForAppleMenu(w, foreground: foreground, combo: nil, d)
        }
        // A key that went down always comes up, even when the action is cancelled between them.
        for k in Keys.textEvents(String(ch)) {
          if k.down { try post(.key(k), w, start, a, foreground: foreground, d); d.typed += 1 }
          else { platform.post(.key(k), pid: w.pid, window: w, foreground: foreground) }
          platform.pause(k.down ? 0.001 : 0.004)
        }
        // A Tab or Return can move focus into a password field: the rest of the text never follows it there.
        moved = Self.movesFocus(ch)
        if moved {
          platform.pause(0.03)
          if platform.isFocusedSecure(pid: w.pid) { throw secureFocus(d) }
          clear = d.typed
        }
        // A look that was not answered has not said that no password field has the keyboard, so the rest of the
        // text does not follow it either. After the last character there is no rest, and nothing to hold.
        if moved, looksDecide, i < last, try !keyboardLookAnswered(w, d) { throw Self.lookAfterAMoveUnanswered(w, d) }
      }
      // And once after the last key, so that a text shorter than the gap between two looks gets one too. Nothing
      // is left to hold back by then, so this look only names what it finds, a password field too, for the
      // refusal of a field that does not show the text.
      if d.typed > 0, d.strayed == nil { d.strayed = d.look?() }
    case .keys:
      // Checked before the menu route too: a menu command acts on the app's key window (cmd+w closes it).
      if !foreground { try checkKeyWindow(w) }
      // Untargeted printable keys never go into a password field either.
      if element == nil, a.keys.contains(where: Keys.isTextKey), platform.isFocusedSecure(pid: w.pid) { throw secureFocus(d) }
      // Nor at the frame a browser draws around its page, where they reach nothing in the page.
      if element == nil, !looksDecide, a.keys.contains(where: Keys.isTextKey) { try refuseTextKeysOnBrowserFrame(w) }
      // Keys of the caller's own get one look at what has the keyboard: for the frame, for a look that was not
      // answered, and for the reply.
      if element == nil, looksDecide { d.keyboard = try keyboardOfUntargetedKeys(a, w, d) }
      for (i, combo) in a.keys.enumerated() {
        if i > 0 {
          platform.pause(0.03)
          try checkContinuation()
          if Keys.isTextKey(combo), platform.isFocusedSecure(pid: w.pid) { throw secureFocus(d) }
          // As after a Tab in a text: a key that makes text does not follow a look that was not answered.
          if looksDecide, Keys.isTextKey(combo), try !keyboardLookAnswered(w, d) { throw Self.lookAfterAMoveUnanswered(w, d) }
        }
        // In front a combination of the Mac's own is not posted (holdTheMacsShortcut). A request's keys were all
        // asked before the window came forward: this asks for the ones an act makes itself. And no key goes into
        // the Apple menu, in front or behind, which is asked before every combination (holdKeysForAppleMenu).
        if foreground { try holdTheMacsShortcut(combo, w, d) }
        try holdKeysForAppleMenu(w, foreground: foreground, combo: combo, d)
        // Checked once per combination; once its first key is down, every key in it is released.
        try checkCancelled(start, a, foreground)
        // A background app drops Cmd key events posted to it, so a Cmd combo its menu bar lists is pressed there.
        if !foreground, a.method == .auto, combo.mods.contains(.cmd) {
          let looked = platform.menuEquivalent(pid: w.pid, combo: combo)
          // A menu bar that was not read to the end may list the combination, and a command of the menu bar does
          // not hear key events while its app is not in front. So the keys do not go out as events on a guess.
          if case .unread(let why) = looked { throw Self.menuUnread(w, combo, why, sent: d.combosSent) }
          let resolved = looked.item
          if let expected = a.expectedFacts {
            let approved = expected["menuPath"] as? [String]
            guard approved == resolved?.path.components(separatedBy: " > "), resolved?.disabled != true else {
              throw ScreenError(.staleRef, "the shortcut target changed or is disabled")
            }
          }
          if let hit = resolved {
            // Lookup may take time. Check focus and cancellation again before pressing. The press
            // adapter ignores disabled branches and can find another enabled copy of the command.
            try checkCancelled(start, a, foreground)
            try checkKeyWindow(w)
            // The press searches the bar for the item itself, which can take as long again, and asks once more
            // with the item found. What the caller asks last comes after that (ActRequest.beforeSend).
            let hold = { try self.beforeMenuPress(a, w, start, foreground); try a.beforeSend?() }
            let pressed = try a.expectedFacts == nil
              ? platform.triggerMenuShortcut(pid: w.pid, combo: combo, before: hold)
              : platform.triggerMenuShortcut(pid: w.pid, combo: combo, matching: hit.path, before: hold)
            if let item = pressed {
              d.went()
              d.combosSent += 1
              menuItems.append(item)
              continue
            }
            let reason = hit.disabled ? "is disabled" : "could not be pressed through accessibility"
            throw ScreenError(d.combosSent == 0 ? .needsForeground : .failed, "Menu item \(hit.path) \(reason). Check the command before retrying with method foreground.",
                              extra: ["reason": hit.disabled ? "disabled" : "unpressed", "matched_menu": hit.path])
          }
          try checkCancelled(start, a, foreground)
          try checkKeyWindow(w)
        }
        try a.beforeSend?()
        d.went()
        menuItems.append(nil)
        for k in Keys.events(combo) { platform.post(.key(k), pid: w.pid, window: w, foreground: foreground); platform.pause(0.001) }
        d.combosSent += 1
      }
    case .action, .setValue, .focus:
      throw ScreenError(.badRequest, "\(a.op.rawValue) is accessibility only")
    }
    return menuItems
  }

  /// The refusal for a Cmd combination whose menu bar was not read to the end: the app left a read unanswered, the
  /// search ran out of time, or the bar has more elements than one search reads (MenuShortcuts.search). A menu may
  /// list the combination, and its command does not hear key events while the app is not in front, so the keys did
  /// not go out as events, which is what a combination that no menu lists gets. Nothing of this combination was
  /// sent. `sent` counts the combinations of the same act that went before it: with none the same call is safe to
  /// send again, and the act says either from what was delivered (`retryable`, `combos_sent`).
  static func menuUnread(_ w: WindowInfo, _ combo: Keys.Combo, _ why: MenuShortcuts.Unread, sent: Int) -> ScreenError {
    let what: String
    switch why {
    case .silent: what = "\(w.app) did not answer when its menu bar was read"
    case .slow: what = "\(w.app)'s menu bar was not read to the end in \(Int(MenuShortcuts.budget)) s"
    case .large: what = "\(w.app)'s menu bar has more than \(MenuShortcuts.maxNodes) elements, which is as many as are read"
    }
    let ways = "method foreground sends them to the app in front, and method event posts them to the window without the menu bar, for keys that no menu has"
    let next: String
    if sent > 0 { next = "\(sent) key combination\(sent == 1 ? "" : "s") went before them, so read the window before sending the rest" }
    else if why == .large { next = ways }
    else { next = "the app may be busy, so send the call again. Otherwise \(ways)" }
    return ScreenError(.failed, "\(what), so whether a menu command has \(Keys.display(combo)) is not known and the keys were not sent; \(next)",
                       extra: ["reason": "menu_unknown"])
  }

  /// What the platform asks once its search of the menu bar has found the item an act presses, right before the
  /// press: a shortcut's menu item, Select All, Edit > Paste (Platform.triggerMenuShortcut, Platform.pasteText). A
  /// search takes seconds on a slow menu bar, a paste can make three, and its text is staged first. In that time
  /// the person can stop screen control or start using the window, a lease can run out, and the app's keyboard can
  /// go to another of its windows, where a command of the menu bar then acts. So what the act asked before the
  /// search is asked again of the moment of the press: the stop, the lease and the person's own input, and from
  /// behind the key window. A refusal here has pressed nothing.
  private func beforeMenuPress(_ a: ActRequest, _ w: WindowInfo, _ start: Date, _ foreground: Bool) throws {
    try checkCancelled(start, a, foreground)
    if !foreground { try checkKeyWindow(w) }
  }

  /// Key events posted to a process go to its key window. Refuse when that is not the leased window, so an agent's
  /// typing never lands in another window of the same app, perhaps the one the user is typing in.
  ///
  /// Nothing was sent, and what comes next depends on the window that has the keyboard, which the refusal names
  /// (`blocked_by`). It says that the window has the keyboard, never that it is in front of this one: an app's
  /// windows are listed front to back whether or not they overlap, so a second document beside this one is listed too.
  /// - A modal window has the keyboard with the app in front as well. The refusal is not retryable and names its own
  ///   reason (`blocked`), as a menu command's does (checkKeyWindowForMenu): whoever chooses a way by it has none to
  ///   try but the modal window, and nobody brings the app forward for keys that would be refused there again.
  /// - A second window of the app gives the keyboard up when this one comes forward. The refusal keeps the flag of
  ///   one that sent nothing and names method foreground, with the other window as the second place to act.
  /// - An Open or Save panel is not marked modal (Blocker), and from behind nothing tells whether it keeps the
  ///   keyboard: one that is run for the whole app does, and one that is a sheet on another window is modal for
  ///   that window alone. The way on that is sure is in it, so the refusal names it alone. Once this window was
  ///   raised and the panel still has the keyboard in front of it, it is answered as a dialog (bringForward,
  ///   Blocker.keptThroughRaise).
  ///
  /// An app that names no focused window is asked first whether a dialog of it stands in front of this window
  /// (dialogInFront). One that does has the keys, whatever else the app says of its focus, and the answer is the
  /// modal window's: `blocked`, not retryable. Only with no dialog there is the rest of what the app says read
  /// (keyWindowByLadder). `unanswered` is the refusal for an app that says nothing to go by, where a caller has a
  /// better one than this check's: a look between keys, which does not tell its caller to begin again in front.
  private func checkKeyWindow(_ w: WindowInfo, unanswered: (() -> ScreenError)? = nil) throws {
    let named = platform.focusedWindow(pid: w.pid)
    if named == nil, let dialog = dialogInFront(w) { throw Self.keysBehindDialog(dialog, w, inFront: false) }
    guard let k = named ?? keyWindowByLadder(w) else {
      throw unanswered?() ?? ScreenError(.needsForeground, "\(w.app) does not say which window has keyboard focus, so keys could go elsewhere; retry with method foreground")
    }
    if k != w.id, !platform.ownsFocusedWindow(w) {
      if let b = Blocker.holdingKeys(platform.blockers(w), keyWindow: k) {
        if b.modal {
          throw ScreenError(.needsForeground, "\(b.phrase) is a dialog and has the keyboard, so keys would not reach window \(w.id) in front either; act in window \(b.window.id) instead",
                            retryable: false, extra: ["reason": "blocked", "blocked_by": b.json])
        }
        let way = b.panel ? "; act in window \(b.window.id) instead" : ", so keys would go there; retry with method foreground, or act in window \(b.window.id)"
        throw ScreenError(.needsForeground, "\(b.phrase) has the keyboard, not window \(w.id)" + way, extra: ["blocked_by": b.json])
      }
      if let refused = popoverKeys(w) { throw refused }
      throw ScreenError(.needsForeground, "\(w.app)'s key window is another window, so keys would go there; retry with method foreground")
    }
  }

  /// The refusal for keys aimed at a popover's own window. Its host keeps the keyboard however often the popover is
  /// raised, and has the popover's fields in its tree, so the way on is the host and never the front.
  private func popoverKeys(_ w: WindowInfo) -> ScreenError? {
    guard let id = platform.popoverHost(w), let host = platform.window(id) else { return nil }
    let b = Blocker(window: host, modal: false)
    return ScreenError(.needsForeground, "window \(w.id) is a popover of \(b.phrase), which has its fields and takes its keys; act in window \(id) instead",
                       retryable: false, extra: ["reason": "blocked", "blocked_by": b.json])
  }

  /// Whether a refusal of checkKeyWindow names a modal window of the app (`blocked`). A click in a field behind one
  /// does not bring the keyboard over, since the modal window keeps it, so none is sent for it.
  static func heldByModalWindow(_ refused: ScreenError) -> Bool { refused.extra["reason"] as? String == "blocked" }

  /// The dialog of the app that stands in front of `w`, as a command of the menu bar is held to it (Blocker.dialog):
  /// the frontmost window of the same app in front of `w` that is modal. A window counts when it is on screen and
  /// at least 40 points each way, and it is modal at the modal-panel layer or where accessibility marks it AXModal.
  /// Windows above that layer are no app windows (Stacking.isAppWindow): a pop-up menu, a help tag, a list of
  /// suggestions a field puts up there. So none of those stops typing. It costs one read of the window list, and a
  /// read of AXModal only for a window of the app in front of `w` that the layer does not already mark. System
  /// chrome has no dialog.
  ///
  /// Keys are asked this where the app does not say which window has its keyboard. A modal window takes all its
  /// app's input, so it has the keys whatever else the app says of its focus (its focused element, its main
  /// window), and nothing read after a raise would tell: in front such an app is taken at its pid. So keys, typed
  /// text and a paste for the window behind it are refused before any goes, behind (checkKeyWindow) and in front
  /// (bringForward), and the looks between keys ask again. A write that goes to an element by accessibility is not
  /// keys and is not asked. An app that names its focused window is not asked either: the window it names decides.
  private func dialogInFront(_ w: WindowInfo) -> Blocker? {
    w.systemChrome ? nil : Blocker.dialog(platform.blockers(w))
  }

  /// The refusal for keys meant for a window behind a dialog of its app, where the app does not say which window has
  /// its keyboard (dialogInFront). It is the answer a dialog gets that the app names as its key window: not
  /// retryable, the reason `blocked`, the dialog in `blocked_by`, needs_foreground behind and a failure in front.
  /// The sentence says what stands in front and not what was sent: a value can be written by then, with its keys or
  /// its Return still to come, and the reply says that beside it (`input_sent`).
  static func keysBehindDialog(_ dialog: Blocker, _ w: WindowInfo, inFront: Bool) -> ScreenError {
    ScreenError(inFront ? .failed : .needsForeground,
                "\(dialog.phrase) is a dialog in front of window \(w.id), so keys would not reach window \(w.id)\(inFront ? "" : " in front either"); act in window \(dialog.window.id) instead",
                retryable: false, extra: ["reason": "blocked", "blocked_by": dialog.json])
  }

  /// What a look between keys in front says when the keyboard is no longer the window's: the reason, and the window
  /// in front of it that has the keys, where one does (keysWentTo).
  static func focusChanged(by holder: Blocker?) -> JSON {
    var extra: JSON = ["reason": "focus_changed"]
    if let holder { extra["blocked_by"] = holder.json }
    return extra
  }

  /// The window in front of `w` that has the keys, once a look between keys in front found them elsewhere
  /// (keysElsewhere): the dialog of an app that names no focused window, or the window the app names as its key
  /// window, where that one stands in front of `w` (Blocker.holdingKeys). It may be a dialog that came up, or a
  /// document that a key opened. The look behind names it the same way (checkKeyWindow), so a caller reads one
  /// answer for both: which window to look at before it sends the rest. A key window that does not stand in front
  /// of `w` is not named, and neither is another app that came forward. The windows in front are read once, and
  /// only for this refusal: a look that finds the keyboard where it was reads nothing more than it did.
  private func keysWentTo(_ w: WindowInfo, _ elsewhere: (keyWindow: UInt32?, dialog: Blocker?)?) -> Blocker? {
    if let dialog = elsewhere?.dialog { return dialog }
    guard let k = elsewhere?.keyWindow else { return nil }
    return Blocker.holdingKeys(platform.blockers(w), keyWindow: k)
  }

  /// A command of the app's menu bar acts on the key window, as keys do (checkKeyWindow), and is refused while that
  /// is another window, with the reason `key_window` for a caller to act on. A press on the item cannot bring the
  /// window forward, and a window that was brought forward gives the keyboard back when its foreground hold ends
  /// (keyWindowBack), so the way on is the focus and the press in one hold.
  ///
  /// Unlike keys, the other window is told apart. A press by accessibility reaches its item through any window in
  /// front, so only a modal one stands in the way, and the way on is in it. A second document that merely has the
  /// keyboard is no blocker: "act in that window instead" is no way on for a command meant for this one.
  ///
  /// An app that does not say which window is key is taken at what is in front, as it is for foreground input
  /// (isFront): the frontmost window of the front app. Otherwise bringing the window forward would be no way on.
  ///
  /// Nothing was sent either way, and the two differ in what comes next. With the window in front the command goes
  /// through, so `key_window` keeps the flag of a refusal that sent nothing. A modal window has the keyboard in front
  /// as well: that refusal is not retryable, names its own reason (`blocked`, with the window in `blocked_by`), and
  /// whoever chooses a route by it has none to try. It is the answer whether or not the app says which window is
  /// key: a dialog in front of the window stays in front of it when the window is brought forward.
  private func checkKeyWindowForMenu(_ w: WindowInfo) throws {
    let way = "within one foreground hold, bring this window forward (act focus, method foreground) and press again"
    let key = platform.focusedWindow(pid: w.pid)
    guard !menuCommandsActOn(w, key: key) else { return }
    if let b = Blocker.dialog(platform.blockers(w)) {
      let holds = key == nil ? "is a dialog in front of window \(w.id)" : "is in front of window \(w.id) and has its keyboard"
      throw ScreenError(.needsForeground, "\(b.phrase) \(holds); act in window \(b.window.id) instead",
                        retryable: false, extra: ["reason": "blocked", "blocked_by": b.json])
    }
    guard key != nil else {
      throw ScreenError(.needsForeground, "\(w.app) does not say which window has keyboard focus, so a menu command could act on another window; \(way)",
                        extra: ["reason": "key_window"])
    }
    throw ScreenError(.needsForeground, "\(w.app)'s key window is another window, so a menu command would act there; \(way)",
                      extra: ["reason": "key_window"])
  }

  /// Whether a command of the app's menu bar acts on `w`: it is the app's key window, or, for an app that does not
  /// say which window is key, the frontmost window of the front app.
  private func menuCommandsActOn(_ w: WindowInfo, key: UInt32?) -> Bool {
    if let key { return key == w.id || platform.ownsFocusedWindow(w) }
    return platform.focusedPid() == w.pid && w.onscreen && !w.minimized && platform.frontmostWindow(pid: w.pid) == w.id
  }

  /// The dialog of the app for which a command of the menu bar meant for `w` is held back as things stand: the one
  /// checkKeyWindowForMenu refuses a press for with the reason `blocked`. Nil while the command would act on `w`, and
  /// while all that is missing is `w` in front (`key_window`). A read of the menu bar says it, because a dialog
  /// usually disables the commands too: a caller that finds its command disabled then knows that the window in front
  /// would change nothing, and where to act instead.
  public func dialogHoldingMenuCommands(_ w: WindowInfo) -> Blocker? {
    guard !w.systemChrome, !menuCommandsActOn(w, key: platform.focusedWindow(pid: w.pid)) else { return nil }
    return Blocker.dialog(platform.blockers(w))
  }

  /// What the reply to a read of `w` says beside the text: `blocked_by`, the dialog that holds the menu bar's
  /// commands back (dialogHoldingMenuCommands), on a read of the app's menu bar itself while there is one. A read
  /// under a ref is of one menu or one item, by a caller that has read the bar, and says nothing more. Asked as
  /// things stand, whatever text the read gives. The hello says `ax_menubar_dialog` for a helper that looks, so
  /// that a caller can tell a bar with no dialog over it from a helper that names none.
  public func menuBarReadFields(_ w: WindowInfo, menubar: Bool, ref: String?) -> JSON {
    guard menubar, ref == nil, let dialog = dialogHoldingMenuCommands(w) else { return [:] }
    return ["blocked_by": dialog.json]
  }

  /// The menu items a menu item hangs from, outermost first: the menu bar item, then the item of each submenu on the
  /// way down. Read off the element's own ancestors, so it is the path that is there, whatever names led to the
  /// element. `describe` gives it to a classifier as `menuPath`, and `checkMenuBarItem` refuses by it, so the two
  /// cannot name different menus. `step` runs before each read.
  func menuItemsAbove(_ e: P.Element, step: () throws -> Void = {}) throws -> [(element: P.Element, info: NodeInfo)] {
    var above: [(element: P.Element, info: NodeInfo)] = [], current = e
    for _ in 0..<15 {
      try step()
      guard let parent = platform.parent(current) else { break }
      guard let item = platform.info(parent) else { throw ScreenError(.staleRef, "the menu above the target could not be read; look again") }
      if item.role == "AXMenuItem" || item.role == "AXMenuBarItem" { above.insert((element: parent, info: item), at: 0) }
      else if item.role != "AXMenu" { break }
      current = parent
    }
    return above
  }

  /// An item of an app's menu bar is not a control of the window this act names. Two checks follow from where it
  /// sits. Only a menu that hangs from a menu bar item counts: a context menu or a pop-up button's menu is the
  /// window's own. Only an act on a ref comes here: a click by point or a key is not looked up in the menu bar.
  ///  - The Apple menu is the Mac's, not the app's. Restart, Shut Down and Sleep carry no shortcut for the session
  ///    shortcut check to catch, so the menu and everything in it is refused by where it sits, whatever the method.
  ///    It is known by its title and by its place (isAppleMenu below).
  ///  - A command acts on the app's key window, which can be another document than this one, so Close, Save or
  ///    Export would land there. The key window is checked as it is for keys and for a shortcut's menu item, unless
  ///    the act itself brings the window forward. What acts on no window is let through: opening a menu from the
  ///    bar, opening a submenu, and cancelling.
  private func checkMenuBarItem(_ e: P.Element, _ info: NodeInfo, _ a: ActRequest, _ w: WindowInfo, foreground: Bool) throws {
    guard info.role == "AXMenuItem" || info.role == "AXMenuBarItem" else { return }
    var outermost = try menuItemsAbove(e).first
    if outermost == nil, info.role == "AXMenuBarItem" { outermost = (element: e, info: info) }
    guard let top = outermost, top.info.role == "AXMenuBarItem" else { return }
    if try isAppleMenu(top.element, top.info) {
      // Refused by where it stands, the refusal says which item was taken for it: an app whose bar starts with a
      // menu of its own has that menu refused, and its caller is told why.
      let title = top.info.label.isEmpty ? "" : " (\"\(AXTree.clean(top.info.label, 40))\")"
      let said = AXTree.isAppleMenu(top.info)
        ? "the Apple menu is the Mac's, not \(w.app)'s (Restart, Shut Down, Log Out); nothing in it is pressed by ref"
        : "the first item of \(w.app)'s menu bar\(title) is the Apple menu, whatever it is titled: it is the Mac's (Restart, Shut Down, Log Out), and nothing in it is pressed by ref"
      throw ScreenError(.badRequest, said, retryable: false, extra: ["reason": "apple_menu"])
    }
    // A status item's menu is reached through the menu bar's own window, which is nobody's key window.
    guard !w.systemChrome, info.role == "AXMenuItem", !foreground, [.press, .click, .action].contains(a.op) else { return }
    if a.op == .action, a.action.flatMap({ AXTree.resolveAction($0, in: info.actions) }) == "AXCancel" { return }
    if platform.children(e).contains(where: { platform.info($0)?.role == "AXMenu" }) { return }
    try checkKeyWindowForMenu(w)
  }

  /// Whether a menu bar item is the Apple menu: by its title, or by standing first in its app's menu bar, where
  /// macOS puts the Apple menu whatever it is titled. The bar asked for is the one that the item's own app names
  /// as its menu bar, whichever window the item was reached through. So a status item, which hangs from another
  /// bar, is never the first of it, and neither is the first menu of a bar drawn inside a window.
  ///  - An app that names no menu bar, or an empty one, leaves the title to go by, as before the place was asked.
  ///  - An app that did not answer may have a menu bar all the same, so the item cannot be told from the Apple
  ///    menu. The act is refused with nothing sent, and the same call may be taken the next time.
  private func isAppleMenu(_ item: P.Element, _ info: NodeInfo) throws -> Bool {
    if AXTree.isAppleMenu(info) { return true }
    let first = platform.firstMenuBarItem(appOf: item)
    if let found = first.item { return found == item }
    guard first.answered else {
      throw ScreenError(.failed, "the app did not answer which item stands first in its menu bar, so the Apple menu could not be told from the app's own menus and nothing was pressed; the app may be busy, so send the call again",
                        extra: ["reason": "menu_unknown"])
    }
    return false
  }

  private func inWindow(_ p: CGPoint, _ w: WindowInfo) -> Bool {
    p.x >= w.frame.minX && p.x <= w.frame.maxX && p.y >= w.frame.minY && p.y <= w.frame.maxY
  }

  private func sendPointer(_ a: ActRequest, _ w: WindowInfo, _ p: CGPoint, start: Date, foreground: Bool, _ d: Delivery) throws {
    guard inWindow(p, w) else {
      throw ScreenError(.badRequest, "target point is outside the window; scroll it into view first", retryable: false)
    }
    let flags = a.mods.reduce(CGEventFlags()) { $0.union($1.flag) }
    let local = { (g: CGPoint) in WindowSpace.toLocal(g, frame: w.frame) }
    // The Apple menu is not the window's, and no pointer event goes to it (holdPointerForAppleMenu). Asked before
    // anything is posted, for the point where a button goes down or a scroll goes and, below, for the points a
    // drag is led over and the one where it lets go. A drag that is under way asks again at every step.
    try holdPointerForAppleMenu(at: p, w, foreground: foreground, sent: d.sent)
    switch a.op {
    case .press, .click:
      // Peekaboo's sequence: a move primer, then down and up pairs with rising click state.
      try post(.mouse(.move, .left, global: p, local: local(p), clickState: 0, flags: []), w, start, a, foreground: foreground, d)
      platform.pause(0.012)
      for i in 1...a.count {
        try post(.mouse(.down, a.button, global: p, local: local(p), clickState: i, flags: flags), w, start, a, foreground: foreground, d)
        platform.pause(0.028)
        // The up always follows a down, even if the user arrived in between, so no app is left with a held button.
        platform.post(.mouse(.up, a.button, global: p, local: local(p), clickState: i, flags: flags), pid: w.pid, window: w, foreground: foreground)
        if i < a.count { platform.pause(0.08) }
      }
    case .drag:
      guard let to = try endPoint(a, w) else { throw ScreenError(.badRequest, "drag needs to") }
      let path = try [p] + a.waypoints.prefix(32).map { try targetPoint($0, w, a.generation) } + [to]
      for pt in path {
        guard inWindow(pt, w) else {
          throw ScreenError(.badRequest, "drag point is outside the window; scroll it into view first", retryable: false)
        }
      }
      for pt in path.dropFirst() { try holdPointerForAppleMenu(at: pt, w, foreground: foreground, sent: d.sent) }
      try post(.mouse(.move, .left, global: p, local: local(p), clickState: 0, flags: []), w, start, a, foreground: foreground, d)
      platform.pause(0.012)
      try post(.mouse(.down, a.button, global: p, local: local(p), clickState: 1, flags: flags), w, start, a, foreground: foreground, d)
      platform.pause(0.05)
      var last = p
      for seg in zip(path, path.dropFirst()) {
        for s in 1...12 {
          let t = CGFloat(s) / 12
          let q = CGPoint(x: seg.0.x + (seg.1.x - seg.0.x) * t, y: seg.0.y + (seg.1.y - seg.0.y) * t)
          do {
            // With the button held the pointer does not cross the Apple menu either, where a press on another item
            // of the bar would open it: every point on the way is asked for, as the two ends were.
            try holdPointerForAppleMenu(at: q, w, foreground: foreground, .dragBack, sent: true)
            try post(.mouse(.drag, a.button, global: q, local: local(q), clickState: 1, flags: flags), w, start, a, foreground: foreground, d)
          } catch {
            // Cancelled partway: drag back to where it started and release there, so nothing drops on whatever is
            // under the pointer now. Follows vercel-labs/agent-desktop (Apache-2.0), mouse_drag.rs.
            platform.post(.mouse(.drag, a.button, global: p, local: local(p), clickState: 1, flags: flags), pid: w.pid, window: w, foreground: foreground)
            platform.post(.mouse(.up, a.button, global: p, local: local(p), clickState: 1, flags: flags), pid: w.pid, window: w, foreground: foreground)
            throw error
          }
          last = q
          platform.pause(0.015)
        }
      }
      platform.pause(0.05)
      platform.post(.mouse(.up, a.button, global: last, local: local(last), clickState: 1, flags: flags), pid: w.pid, window: w, foreground: foreground)
    case .scroll:
      // dy > 0 scrolls toward the end of the content, like a web page's scrollBy; the wheel's sign is the opposite.
      let ticks: [(Int32, Int32)]
      if a.unit == .line {
        let n = Int(max(abs(a.dx), abs(a.dy)).rounded())
        ticks = (0..<max(1, min(n, 200))).map { i in
          (Double(i) < abs(a.dy).rounded() ? Int32(-a.dy.sign()) : 0, Double(i) < abs(a.dx).rounded() ? Int32(-a.dx.sign()) : 0)
        }
      } else {
        let step = 40.0
        let n = Int((max(abs(a.dx), abs(a.dy)) / step).rounded(.up))
        ticks = (0..<max(1, min(n, 400))).map { i in
          let ry = min(step, abs(a.dy) - Double(i) * step), rx = min(step, abs(a.dx) - Double(i) * step)
          return (Int32(-a.dy.sign() * max(0, ry)), Int32(-a.dx.sign() * max(0, rx)))
        }
      }
      for (vy, vx) in ticks {
        try post(.scroll(dx: vx, dy: vy, unit: a.unit, global: p, local: local(p)), w, start, a, foreground: foreground, d)
        platform.pause(0.012)
      }
    default:
      throw ScreenError(.badRequest, "\(a.op.rawValue) is not a pointer action")
    }
  }

  private func endPoint(_ a: ActRequest, _ w: WindowInfo) throws -> CGPoint? {
    try a.to.map { try targetPoint($0, w, a.generation) }
  }

  private func targetPoint(_ t: Target, _ w: WindowInfo, _ generation: Int?) throws -> CGPoint {
    switch t {
    case .point(let p):
      guard p.x >= 0, p.y >= 0, p.x <= w.frame.width, p.y <= w.frame.height else {
        throw ScreenError(.badRequest, "point \(Int(p.x)),\(Int(p.y)) is outside the window (\(Int(w.frame.width))×\(Int(w.frame.height)))")
      }
      return WindowSpace.toGlobal(p, frame: w.frame)
    case .ref(let r):
      let (e, info, _, attachedDialog) = try liveWithWindows(r, window: w, generation: generation)
      if let dialogWindow = attachedDialog { throw attachedDialogPointerRefusal(dialogWindow: dialogWindow, host: w) }
      guard let f = info.frame else { throw ScreenError(.staleRef, "\(r) has no position in the window; read it again") }
      let to = pointerAim(e, info, frame: f, in: w)
      guard inWindow(to.point, w) else {
        throw ScreenError(.badRequest, "\(r) is outside the window; scroll it into view first", retryable: false)
      }
      // A drag does not pass through, or end at, an element that is out of view either.
      if to.away { throw Self.outOfViewRefusal(Self.refNamed(r, info), info) }
      return to.point
    }
  }

  func describe(_ a: ActRequest, _ w: WindowInfo, _ info: NodeInfo?) -> String {
    let verb: String = switch a.op {
    case .press, .click: a.button == .right ? "right-clicking" : (a.count == 2 ? "double-clicking" : "clicking")
    case .action: a.action.flatMap(Semantic.parse) == .choose ? "choosing in" : "doing \(a.action.map { AXTree.shortAction($0) } ?? "an action") on"
    case .drag: "dragging"
    case .scroll: "scrolling"
    case .type: "typing into"
    case .keys: "pressing \(a.keys.count == 1 ? "a key" : "keys") in"
    case .setValue: "setting"
    case .focus: "focusing"
    }
    let what = info.map { $0.label.isEmpty ? AXTree.shortRole($0.role) : "\"\(AXTree.clean($0.label, 30))\"" }
    return [verb, what, "in \(w.app)"].compactMap { $0 }.joined(separator: " ")
  }
}

private extension Double {
  func sign() -> Double { self > 0 ? 1 : self < 0 ? -1 : 0 }
}

extension Runner {
  /// Whether keys sent to a window from behind would reach it as things stand: what a `type` or `keys` act asks of
  /// the app before any key (checkKeyWindow), asked here with nothing sent. It is for a caller that clicks first
  /// and types after, as a fill at a point does: the keys are refused when they come, which is after the click, so
  /// the caller asks before it clicks, and keeps the click where it could not bring the keyboard.
  ///
  /// The answer is `keys_reach: true`, or the refusal those keys would get, as they would get it: the same code,
  /// sentence and flag, the window that has the keyboard in `blocked_by` where the check names one, and `blocked`
  /// for a dialog of the app, which keeps the keyboard whatever is clicked behind it and in front as well. A
  /// refusal that names no reason gets `key_window`, as a dropdown's keys and a menu command have it, so a caller
  /// has a word to go by: the window is not its app's key window, or the app does not say that it is.
  ///
  /// It says how things stand and not what a click would change: a click sent to a window can bring its app's
  /// keyboard to it, and nothing read before the click tells whether this app does that. So a caller that clicks
  /// for the keyboard asks again when its click was answered.
  public func keysReach(window id: UInt32, systemChrome: Bool = false) throws -> JSON {
    guard !platform.isLocked() else { throw ScreenError(.locked) }
    guard let w = platform.window(id), !w.systemChrome || systemChrome else { throw ScreenError(.noWindow) }
    guard !w.minimized else { throw ScreenError(.minimized) }
    guard !platform.isHidden(bundle: w.bundle) else { throw ScreenError(.hiddenApp) }
    do { try checkKeyWindow(w) } catch var refused as ScreenError {
      if refused.extra["reason"] == nil { refused.extra["reason"] = "key_window" }
      throw refused
    }
    return ["keys_reach": true]
  }
}
