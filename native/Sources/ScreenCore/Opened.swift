// What an act opened. A press, a click or a state verb can bring up a sheet, a dialog, an alert, a popover or a
// menu, and the next step is usually in it. The runner reads the app's windows before and after such an act. When
// one appeared it reads what is open over the target window, once. These rules say which windows count as the
// app's, which of what is open came with the act, what the reply calls it, and when a press that came back with an
// error ran all the same. All of it is pure, so it runs under test without a desktop.
import CoreGraphics
import Foundation

public enum Opened {
  /// What a reply calls something that opened.
  public enum Kind: String, CaseIterable {
    case sheet, dialog, alert, popover, menu
    /// A window of the app's that nothing open over the target accounts for: a dialog of its own, a document, a
    /// list drawn above the app's windows.
    case window
    /// An Open or Save panel over the target. It runs in AppKit's service, not in the app.
    case panel
  }

  /// One thing that opened, as the reply lists it: a surface over the target window, with a ref to read it or to
  /// act in it, or a window, with its number.
  public struct Entry: Equatable {
    public var kind: Kind
    public var ref: String?
    public var window: UInt32?
    /// A surface's name or a window's title; empty when it has none.
    public var name: String
    public init(kind: Kind, ref: String? = nil, window: UInt32? = nil, name: String = "") {
      self.kind = kind; self.ref = ref; self.window = window; self.name = name
    }
    public var json: JSON {
      var j: JSON = ["kind": kind.rawValue]
      if let ref { j["ref"] = ref }
      if let window { j["window"] = Int(window) }
      if !name.isEmpty { j[window == nil ? "label" : "title"] = name }
      return j
    }
  }

  /// At most this many are described in a reply. The rest are counted.
  public static let limit = 4
  /// After a press that came back unclear the app's windows are read up to this many more times, this far apart:
  /// an alert takes a moment to come up.
  public static let looks = 10
  public static let lookGap = 0.05

  /// What an open surface is, from its accessibility role and subrole. Nil for anything else.
  public static func kind(role: String, subrole: String) -> Kind? {
    if role == "AXMenu" { return .menu }
    for name in [role, subrole] {
      switch name {
      case "AXSheet": return .sheet
      case "AXPopover": return .popover
      case "AXAlert": return .alert
      case "AXDialog", "AXSystemDialog": return .dialog
      default: continue
      }
    }
    return nil
  }

  /// Whether a window on screen is one whose coming or going is the app's doing, as far as the window server can
  /// say. `owner` is the window's process and `pid` the app's. Up to the modal-panel layer it is one of the app's
  /// own windows (`appWindow`: an ordinary window, a sheet, a floating panel, a dialog), or an Open or Save panel
  /// shown for the app (`panelForApp`), which belongs to AppKit's service. Above that it is what the app itself
  /// shows up to pop-up menus (a menu, a combo box's list), but never a status item in the menu bar (`status`).
  /// Higher still sit help tags and drag images, which come and go with the user's pointer.
  public static func counts(layer: Int, owner: Int32, pid: Int32, appWindow: Bool, status: Bool, panelForApp: Bool) -> Bool {
    if layer > Stacking.maxAppLayer { return owner == pid && layer <= Stacking.maxChromeLayer && !status }
    return appWindow && (owner == pid || panelForApp)
  }

  /// Whether an Open or Save panel is shown for the app. Its service's name says whose it is (Stacking.panelHost).
  /// Where the name does not say, a panel that lies over the target is taken to be the app's.
  public static func panelIsFor(app: String, host: String?, overTarget: Bool) -> Bool {
    host.map { $0 == app } ?? overTarget
  }

  /// Which of the surfaces open over a window came with the act. `surfaces` holds, for each, the number of the
  /// window it is drawn in where it names one of its own, and `appeared` the app's windows that were not there
  /// before the act. A surface in a window that appeared opened. One that names no window (a menu can) opened when
  /// a window appeared that no other surface accounts for, and it then stands for every such window. `windows` are
  /// the ones that appeared and that nothing stands for, lowest number first.
  public static func pick(surfaces: [UInt32?], appeared: Set<UInt32>) -> (surfaces: [Int], windows: [UInt32]) {
    var left = appeared
    var picked: [Int] = []
    for (i, window) in surfaces.enumerated() {
      if let window, appeared.contains(window) { picked.append(i); left.remove(window) }
    }
    let unnamed = surfaces.indices.filter { surfaces[$0] == nil }
    if !left.isEmpty, !unnamed.isEmpty { picked.append(contentsOf: unnamed); left = [] }
    return (picked.sorted(), left.sorted())
  }

  /// The reply's list: at most `limit` entries, and how many more there were.
  public static func listed(_ entries: [Entry]) -> (opened: [JSON], more: Int) {
    (entries.prefix(limit).map(\.json), max(0, entries.count - limit))
  }

  /// What an accessibility action answered when it came back without a clear yes or no: an error after which it
  /// may have run all the same, or no answer in time. AppKit answers a press that way while the alert or the sheet
  /// the press itself raised is up. Nil for a clear answer, and where accessibility is switched off for the helper.
  public static func unclear(_ r: AXOutcome) -> String? {
    switch r {
    case .failed(let why): return r.isDenied ? nil : why
    case .stillRunning: return "no answer in time"
    case .ok, .unsupported: return nil
    }
  }
}
