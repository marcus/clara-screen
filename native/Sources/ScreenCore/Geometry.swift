// Coordinates. Global points follow macOS's CG convention: origin at the top left of the main display, y down,
// other displays at their arranged offsets (negative allowed). Window-local points are top-left points inside a window frame.
// Cocoa (AppKit window placement) puts the origin at the bottom left of the main display, y up.
import Foundation

public struct Display: Equatable {
  public let id: UInt32
  public let frame: CGRect     // global points
  public let scale: CGFloat    // backing pixels per point
  public let main: Bool
  public init(id: UInt32, frame: CGRect, scale: CGFloat, main: Bool) {
    self.id = id; self.frame = frame; self.scale = scale; self.main = main
  }
  public var json: JSON { ["id": Int(id), "frame": rectJSON(frame), "scale": Double(scale), "main": main] }
}

public struct DisplayMap {
  public let displays: [Display]
  public init(_ displays: [Display]) { self.displays = displays }

  public var main: Display? { displays.first(where: \.main) ?? displays.first }
  public var desktop: CGRect { displays.map(\.frame).reduce(CGRect.null) { $0.union($1) } }

  public func display(id: UInt32) -> Display? { displays.first { $0.id == id } }

  /// The display holding a global point; nearest display when the point is in a gap.
  public func display(at p: CGPoint) -> Display? {
    if let d = displays.first(where: { $0.frame.contains(p) }) { return d }
    return displays.min { distance($0.frame, p) < distance($1.frame, p) }
  }
  /// The display holding most of a rect (a window's display).
  public func display(for r: CGRect) -> Display? {
    let best = displays.max { area($0.frame.intersection(r)) < area($1.frame.intersection(r)) }
    if let best, area(best.frame.intersection(r)) > 0 { return best }
    return display(at: CGPoint(x: r.midX, y: r.midY))
  }

  /// Global top-left rect to Cocoa screen coordinates, for placing overlay windows.
  public func cocoa(_ r: CGRect) -> CGRect {
    let h = main?.frame.height ?? 0
    return CGRect(x: r.minX, y: h - r.maxY, width: r.width, height: r.height)
  }
  public func cocoa(_ p: CGPoint) -> CGPoint {
    CGPoint(x: p.x, y: (main?.frame.height ?? 0) - p.y)
  }

  private func distance(_ r: CGRect, _ p: CGPoint) -> CGFloat {
    let dx = max(r.minX - p.x, 0, p.x - r.maxX), dy = max(r.minY - p.y, 0, p.y - r.maxY)
    return (dx * dx + dy * dy).squareRoot()
  }
  private func area(_ r: CGRect) -> CGFloat { r.isNull ? 0 : r.width * r.height }
}

public enum Shot {
  public static let defaultEdge = 1280, minEdge = 64
  /// The longest side an explicit `edge` may ask for, whatever the source's shape.
  public static let maxEdge = 3840
  /// Outputs of at most this many pixels are never capped by `maxEdge`: a 3008 x 30 pt menu bar is 6016 x 60 pixels,
  /// a fraction of one ordinary window shot, and squeezing it to fit an edge makes its text unreadable.
  public static let smallArea = 1920 * 1200
  /// Below this many pixels on its short side a default-sized strip is no longer legible.
  public static let legibleShortSide = 24

  /// Where a capture may be written, or nil when it may not: `out` made standard first (so `..` and doubled slashes
  /// are judged as the path they name), an absolute .jpg or .jpeg under the home folder or a temporary folder (/tmp,
  /// /private/tmp, `temp`), in a directory that really is there once symlinks are followed. Never an external
  /// volume, which can raise a removable-volume prompt on the user's screen, and never anywhere else, so no arbitrary
  /// file is overwritten. `real` follows symlinks (Shot.realPath).
  public static func outPath(_ out: String, home: String, temp: String, real: (String) -> String = Shot.realPath) -> String? {
    guard out.hasPrefix("/") else { return nil }
    let std = (out as NSString).standardizingPath
    guard [".jpg", ".jpeg"].contains(where: { std.lowercased().hasSuffix($0) }) else { return nil }
    func under(_ path: String, _ root: String) -> Bool {
      let root = root.count > 1 && root.hasSuffix("/") ? String(root.dropLast()) : root
      return !root.isEmpty && path.hasPrefix(root + "/")
    }
    // standardizingPath drops /private from a path that exists without it, so both spellings are named.
    let named = [home, "/tmp", "/private/tmp", temp, (temp as NSString).standardizingPath]
    guard named.contains(where: { under(std, $0) }) else { return nil }
    let dir = real((std as NSString).deletingLastPathComponent) + "/"
    guard !dir.hasPrefix("/Volumes/"), [real(home), "/private/tmp", "/private/var/folders"].contains(where: { under(dir, $0) }) else { return nil }
    return std
  }

  /// `path` with symlinks followed (realpath), through its deepest folder that exists: a capture's folder may not
  /// be made yet, and what is not there holds no symlink.
  public static func realPath(_ path: String) -> String {
    var head = path, tail: [String] = []
    while true {
      if let r = realpath(head, nil) {
        defer { free(r) }
        return tail.reversed().reduce(String(cString: r)) { ($0 as NSString).appendingPathComponent($1) }
      }
      let parent = (head as NSString).deletingLastPathComponent
      if parent == head || parent.isEmpty { return path }
      tail.append((head as NSString).lastPathComponent)
      head = parent
    }
  }

  /// The edge an explicit request gets with nothing known of the source: between `minEdge` and `maxEdge`.
  public static func clampEdge(_ e: Int?) -> Int { min(maxEdge, max(minEdge, e ?? defaultEdge)) }

  /// The edge a capture of `points` at `scale` uses, and whether the request was cut down to it.
  /// - No request: `defaultEdge`, except for a wide thin strip (a menu bar, a toolbar window) the default would
  ///   squeeze under `legibleShortSide`: that one is shot at one pixel per point, when that is a small image.
  /// - A request: itself up to `maxEdge`, and past it up to the source's own pixels while the output stays within
  ///   `smallArea`. Never under `minEdge`.
  /// `clamped` is true only when the output is smaller, or larger, than the request asked for: a request past the
  /// source's own pixels is met in full by the source, so it is not clamped.
  public static func resolveEdge(requested: Int?, points: CGSize, scale: CGFloat) -> (edge: Int, clamped: Bool) {
    let pw = points.width * scale, ph = points.height * scale
    let longest = max(pw, ph), shortest = min(pw, ph)
    guard longest >= 1, shortest > 0 else { return (clampEdge(requested), false) }
    let native = Int(longest.rounded())
    // The longest edge whose output stays within smallArea: area scales with the square of the edge.
    let areaEdge = Int((CGFloat(smallArea) * longest / shortest).squareRoot().rounded(.down))
    guard let requested else {
      let shortAtDefault = shortest * min(1, CGFloat(defaultEdge) / longest)
      let onePerPoint = Int(max(points.width, points.height).rounded())
      if shortAtDefault < CGFloat(legibleShortSide), onePerPoint > defaultEdge, onePerPoint <= min(native, areaEdge) {
        return (onePerPoint, false)
      }
      return (defaultEdge, false)
    }
    let cap = max(maxEdge, min(native, areaEdge))
    let edge = min(cap, max(minEdge, requested))
    if requested < minEdge { return (edge, native > requested) }
    return (edge, edge < requested && native > edge)
  }

  /// Output size in pixels for a source of `points` captured at `scale`, so its long side is at most `edge`.
  /// Never upscales past the source's own pixels.
  public static func outputSize(points: CGSize, scale: CGFloat, edge: Int) -> (width: Int, height: Int) {
    let pw = points.width * scale, ph = points.height * scale
    let longest = max(pw, ph)
    guard longest > 0 else { return (0, 0) }
    let s = min(1, CGFloat(edge) / longest)
    return (max(1, Int((pw * s).rounded())), max(1, Int((ph * s).rounded())))
  }

  /// A sheet or its popover can cause a whole window group to be squeezed into one frame,
  /// even with an exact filter rect. An untitled app panel crossing an edge is ambiguous
  /// from either side, regardless of whether AX identifies the target as a sheet.
  public static func isolateSheet(window: WindowInfo, behind: [CGRect], untitledAbove: [CGRect] = [],
                                  isSheet: () -> Bool?) -> Bool {
    guard !window.systemChrome else { return false }
    func crossesEdge(_ other: CGRect) -> Bool {
      !window.frame.intersection(other).isEmpty && !window.frame.contains(other) && !other.contains(window.frame)
    }
    if untitledAbove.contains(where: crossesEdge) || (window.title.isEmpty && behind.contains(where: crossesEdge)) {
      return true
    }
    guard !behind.isEmpty else { return false }
    if let known = isSheet() { return known }
    return window.title.isEmpty && behind.contains { parent in
      abs(parent.midX - window.frame.midX) <= 1 && parent.contains(window.frame)
    }
  }

  /// How a single-window capture's content lines up with the window. ScreenCaptureKit can widen a window filter's
  /// content (SCContentFilter.contentRect) past the window, for an attached popup or menu; sizing the output from the
  /// window then squeezes that content into the window's shape and skews every pixel coordinate.
  public enum WindowFit: Equatable {
    case exact                 // content is the window: map pixels with the window frame
    case crop(CGRect)          // crop these pixels (top-left origin) out of a capture of the whole content
    case unknown               // wider content at an unknown place: isolate the target or fail
  }

  /// `content` is the filter's content rect in points, `window` the window's global frame, `scale` output pixels per
  /// point. Content in global coordinates that holds the window is cropped; content of the window's own size is exact.
  /// When isolating an attachment the filter can still report the whole group's original bounds.
  public static func windowFit(content: CGRect, window: CGRect, scale: CGFloat, isolated: Bool = false) -> WindowFit {
    if isolated { return .exact }
    let tol: CGFloat = 1
    if content.isEmpty || (abs(content.width - window.width) <= tol && abs(content.height - window.height) <= tol) { return .exact }
    let grown = content.insetBy(dx: -tol, dy: -tol)
    guard grown.contains(window) else { return .unknown }
    return .crop(CGRect(x: (window.minX - content.minX) * scale, y: (window.minY - content.minY) * scale,
                        width: window.width * scale, height: window.height * scale).integral)
  }

  /// Output pixels per point; core uses it with the frame to map a shot pixel back to points.
  public static func scale(points: CGSize, output: (width: Int, height: Int)) -> Double {
    points.width > 0 ? Double(output.width) / Double(points.width) : 1
  }

  /// Edge sizing when only a crop `rect` of a window is wanted: resolve `requested` against the crop's own shape,
  /// then ask the window capture for enough resolution (capped at native `scale`) that the cropped pixels hit that size.
  public static func windowEdgeForCrop(cropSize: CGSize, windowSize: CGSize, scale: CGFloat, requested: Int?) -> (edge: Int, clamped: Bool, windowEdge: Int) {
    let r = resolveEdge(requested: requested, points: cropSize, scale: scale)
    let out = outputSize(points: cropSize, scale: scale, edge: r.edge)
    let needed = cropSize.width > 0 ? min(scale, CGFloat(out.width) / cropSize.width) : scale
    let windowEdge = max(minEdge, Int((max(windowSize.width, windowSize.height) * needed).rounded()))
    return (r.edge, r.clamped, windowEdge)
  }

  /// Maps a requested window-local crop `rect` onto an already-captured image covering global `captured` of global `window`.
  /// Returns nil when the crop falls outside the window or captured region.
  public static func cropPlan(rect: CGRect, window: CGRect, captured: CGRect, imageSize: (width: Int, height: Int)) -> (local: CGRect, global: CGRect, pixels: CGRect)? {
    guard imageSize.width > 0, imageSize.height > 0, captured.width > 0, captured.height > 0 else { return nil }
    let localReq = rect.intersection(CGRect(origin: .zero, size: window.size))
    guard !localReq.isNull, localReq.width >= 1, localReq.height >= 1 else { return nil }
    let globalReq = CGRect(x: window.minX + localReq.minX, y: window.minY + localReq.minY, width: localReq.width, height: localReq.height)
    let global = globalReq.intersection(captured)
    guard !global.isNull, global.width >= 1, global.height >= 1 else { return nil }
    let local = CGRect(x: global.minX - window.minX, y: global.minY - window.minY, width: global.width, height: global.height)
    let sx = CGFloat(imageSize.width) / captured.width, sy = CGFloat(imageSize.height) / captured.height
    let px = CGRect(x: (global.minX - captured.minX) * sx, y: (global.minY - captured.minY) * sy,
                    width: global.width * sx, height: global.height * sy)
      .integral.intersection(CGRect(x: 0, y: 0, width: imageSize.width, height: imageSize.height))
    guard !px.isNull, px.width >= 1, px.height >= 1 else { return nil }
    return (local, global, px)
  }
}

public enum WindowSpace {
  public static func toGlobal(_ p: CGPoint, frame: CGRect) -> CGPoint { CGPoint(x: frame.minX + p.x, y: frame.minY + p.y) }
  public static func toLocal(_ p: CGPoint, frame: CGRect) -> CGPoint { CGPoint(x: p.x - frame.minX, y: p.y - frame.minY) }
  /// The point at the middle of an element, for clicking a ref or gliding a cursor to it.
  public static func center(_ r: CGRect) -> CGPoint { CGPoint(x: r.midX, y: r.midY) }
}

/// Where the agent's cursor starts and ends for one action, so it reads as one hand that stays where it last was
/// rather than flying in afresh for every call. Pure: the overlay supplies what it remembers.
public enum CursorPath {
  /// A hidden cursor's position is remembered this long.
  public static let memory: TimeInterval = 30
  /// The cursor stays up this long after its last lease ends, so one-shot calls in a row do not blink it.
  public static let linger: TimeInterval = 15
  public static func lingerSeconds(_ setting: Double?) -> TimeInterval {
    guard let setting, !setting.isNaN else { return linger }
    return min(120, max(0, setting))
  }
  /// A parked cursor this close to the window still belongs to it.
  public static let nearWindow: CGFloat = 40
  /// A cursor with no remembered position appears this far up and left of its first target.
  public static let entryOffset = CGPoint(x: -22, y: -16)

  public struct Move: Equatable {
    public var from: CGPoint, to: CGPoint
    public var duration: Double   // 0: placed, no glide
    public init(from: CGPoint, to: CGPoint, duration: Double) { self.from = from; self.to = to; self.duration = duration }
  }

  /// Whether the last position still counts: the cursor is showing, or was active under `memory` seconds ago.
  public static func remembered(last: CGPoint?, age: TimeInterval?, visible: Bool) -> CGPoint? {
    guard let last else { return nil }
    if visible { return last }
    guard let age, age >= 0, age < memory else { return nil }
    return last
  }

  /// `target` nil is an action with no point (typing, keys): the cursor stays parked where it was when that is in or
  /// near the window, else sits at the window's middle; it never travels. With a target it glides from where it was,
  /// and a cursor with no remembered position appears next to the target.
  public static func plan(target: CGPoint?, window: CGRect, last: CGPoint?, age: TimeInterval?, visible: Bool) -> Move {
    let known = remembered(last: last, age: age, visible: visible)
    guard let target else {
      if let known, window.insetBy(dx: -nearWindow, dy: -nearWindow).contains(known) { return Move(from: known, to: known, duration: 0) }
      let c = WindowSpace.center(window)
      return Move(from: c, to: c, duration: 0)
    }
    if let known { return Move(from: known, to: target, duration: known == target ? 0 : Glide.duration(from: known, to: target)) }
    let from = CGPoint(x: target.x + entryOffset.x, y: target.y + entryOffset.y)
    return Move(from: from, to: target, duration: Glide.duration(from: from, to: target))
  }
}

/// Per-agent cursor timing in monotonic seconds. A read extends the park
/// without reviving a hidden cursor or extending the last action's label.
public struct CursorActivity {
  public enum Phase { case hidden, working, idle }
  public private(set) var phase: Phase = .hidden
  private var idleAt: TimeInterval?
  private var lastTouch: TimeInterval?

  public init() {}

  public mutating func begin() {
    self = CursorActivity()
    phase = .working
  }

  public mutating func park(at now: TimeInterval) {
    guard phase != .hidden else { return }
    if phase == .working && idleAt == nil { idleAt = now + 1.5 }
    lastTouch = now
  }

  public mutating func touch(at now: TimeInterval) {
    if lastTouch != nil { lastTouch = now }
  }

  public mutating func stop() { self = CursorActivity() }

  /// Apply all due changes, including when a timer fires late. Returns the
  /// delay to the next transition, or nil while acting or hidden.
  public mutating func advance(at now: TimeInterval, linger: TimeInterval) -> TimeInterval? {
    guard let lastTouch else { return nil }
    let hideAt = lastTouch + linger
    if now >= hideAt { stop(); return nil }
    if let idleAt {
      if now < idleAt { return min(idleAt, hideAt) - now }
      phase = .idle
      self.idleAt = nil
    }
    return hideAt - now
  }
}

/// The agent cursor's glide: a quadratic Bézier with a perpendicular bend so it reads as a hand moving, not a teleport.
/// The curve follows Peekaboo's AgentCursorView (MIT, Peter Steinberger).
public enum Glide {
  public static func control(from a: CGPoint, to b: CGPoint) -> CGPoint {
    let dx = b.x - a.x, dy = b.y - a.y
    let len = (dx * dx + dy * dy).squareRoot()
    let nx = -dy / max(len, 1), ny = dx / max(len, 1)
    let bend = min(54, max(12, 0.09 * len))
    return CGPoint(x: (a.x + b.x) / 2 + nx * bend, y: (a.y + b.y) / 2 + ny * bend)
  }
  public static func point(from a: CGPoint, to b: CGPoint, t: CGFloat) -> CGPoint {
    if t <= 0 { return a }
    if t >= 1 { return b }
    let c = control(from: a, to: b), u = 1 - t
    return CGPoint(x: u * u * a.x + 2 * u * t * c.x + t * t * b.x, y: u * u * a.y + 2 * u * t * c.y + t * t * b.y)
  }
  public static func easeInOut(_ t: CGFloat) -> CGFloat { t < 0.5 ? 2 * t * t : 1 - pow(-2 * t + 2, 2) / 2 }
  /// Longer moves take longer, between 0.05 s and 0.12 s: enough to see where the cursor went, without a third of
  /// a second spent before every click.
  public static func duration(from a: CGPoint, to b: CGPoint) -> Double {
    let len = Double(((b.x - a.x) * (b.x - a.x) + (b.y - a.y) * (b.y - a.y)).squareRoot())
    return min(0.12, max(0.05, 0.05 + len / 12000))
  }
}
