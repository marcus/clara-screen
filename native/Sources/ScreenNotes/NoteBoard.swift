// What is up, for whom and until when, and where each mark is on the desktop as it stands. Pure: the clock, the
// windows and the elements' frames are handed in.
import Foundation
import ScreenCore

/// Where an element is now, in global points. `clip` is the scrolling area it is in, when it is in one.
public struct NoteSpot: Equatable {
  public let rect: CGRect, clip: CGRect?
  public init(rect: CGRect, clip: CGRect? = nil) { self.rect = rect; self.clip = clip }
}

/// The desktop as a drawing needs it: the windows on screen front to back, and each display's room between the menu
/// bar and the Dock, all in global points.
public struct NoteDesk {
  public struct Window { public let id: UInt32, frame: CGRect; public init(id: UInt32, frame: CGRect) { self.id = id; self.frame = frame } }
  public let displays: DisplayMap, room: [UInt32: CGRect], windows: [Window]
  public init(displays: DisplayMap, room: [UInt32: CGRect] = [:], windows: [Window]) { self.displays = displays; self.room = room; self.windows = windows }
}

/// A mark as the app hands it over, its target found.
public struct NoteMark {
  public enum Place {
    /// A rectangle in window points, good for as long as the window keeps this size and is not scrolled.
    case fixed(CGRect, size: CGSize)
    /// An element, asked where it is while the mark is up. nil when it has no place, and it throws when its app gives no answer.
    case live(() throws -> NoteSpot?)
  }
  public let kind: NoteRequest.Kind, text: String?, step: Int?, window: UInt32, place: Place
  /// The windows it may show over: its own, and a sheet or dialog of that window that holds the element.
  public let homes: Set<UInt32>
  public init(kind: NoteRequest.Kind, text: String? = nil, step: Int? = nil, window: UInt32, homes: Set<UInt32> = [], place: Place) {
    self.kind = kind; self.text = text; self.step = step; self.window = window; self.homes = homes.union([window]); self.place = place
  }
}

/// Whether the person can see a mark now, and if not, why.
public enum NoteShowing: Equatable {
  case shown(CGRect)
  case covered, outOfView, windowNotOnScreen
  /// The window was resized or closed: a fixed mark would point at something else.
  case gone

  public var json: JSON {
    switch self {
    case .shown: ["shown": true]
    case .covered: ["shown": false, "reason": "covered"]
    case .outOfView: ["shown": false, "reason": "out_of_view"]
    case .windowNotOnScreen: ["shown": false, "reason": "window_not_on_screen"]
    case .gone: ["shown": false, "reason": "window_changed"]
    }
  }
}

/// One moment's drawing, before layout.
public struct NoteDrawing: Equatable {
  public struct Caption: Equatable { public let name: String, colour: String, text: String, display: UInt32 }
  public struct Mark: Equatable {
    public let id: Int, kind: NoteRequest.Kind, rect: CGRect, text: String?, step: Int?, colour: String, display: UInt32
    /// Whose mark it is, on the first mark of an agent that has no subtitle up to say so.
    public let name: String?
  }
  public var captions: [Caption] = [], marks: [Mark] = []
  public init() {}
  public var isEmpty: Bool { captions.isEmpty && marks.isEmpty }
}

public struct NoteBoard {
  private struct Pinned { let id: Int, mark: NoteMark; var spot: NoteSpot?, origin: CGPoint? }
  private struct Scene {
    var agent: Agent, order: Int
    var say: (text: String, until: TimeInterval, window: UInt32?)?
    var marks: [Pinned] = [], marksUntil: TimeInterval = 0
    var isEmpty: Bool { say == nil && marks.isEmpty }
  }
  private var scenes: [String: Scene] = [:]
  private var next = 1
  /// Goes up with every change of what is up, so a drawing made before one is told from a drawing made after it.
  public private(set) var revision = 0
  /// The marks the person saw in the last drawing, for a click on one.
  private var visible: [Int: CGRect] = [:]

  public init() {}
  public var isEmpty: Bool { scenes.isEmpty }

  /// Puts up what a request has and leaves the rest of the agent's notes. Returns the ids of the new marks.
  @discardableResult
  public mutating func put(agent: Agent, say: String?, marks: [NoteMark]?, window: UInt32?, seconds: TimeInterval?, now: TimeInterval) -> [Int] {
    revision += 1
    var s = scenes[agent.id] ?? Scene(agent: agent, order: next)
    s.agent = agent
    if let say { s.say = say.isEmpty ? nil : (say, now + (seconds ?? NoteRequest.readingTime(say)), window) }
    var ids: [Int] = []
    if let marks {
      s.marks = marks.map { next += 1; ids.append(next); return Pinned(id: next, mark: $0) }
      s.marksUntil = now + (seconds ?? NoteRequest.marksFor)
    }
    next += 1
    scenes[agent.id] = s.isEmpty ? nil : s
    return ids
  }

  /// Takes down one agent's notes, or everyone's.
  public mutating func clear(agent: String? = nil) {
    if let agent { guard scenes.removeValue(forKey: agent) != nil else { return } } else { guard !scenes.isEmpty else { return }; scenes = [:] }
    revision += 1
  }

  public mutating func expire(now: TimeInterval) {
    change { s in
      if let say = s.say, say.until <= now { s.say = nil }
      if s.marksUntil <= now { s.marks = [] }
    }
  }

  /// The person clicked: a mark on what they clicked has done its work.
  public mutating func clicked(at p: CGPoint) {
    let hit = Set(visible.filter { NoteLayout.outline($0.value).contains(p) }.keys)
    guard !hit.isEmpty else { return }
    change { $0.marks.removeAll { hit.contains($0.id) } }
  }

  /// The window's content moved under its fixed marks. A mark on an element goes with the element.
  public mutating func scrolled(window: UInt32) {
    change { $0.marks.removeAll { if case .fixed = $0.mark.place { return $0.mark.window == window }; return false } }
  }
  public mutating func closed(window: UInt32) { change { $0.marks.removeAll { $0.mark.window == window } } }

  private mutating func change(_ f: (inout Scene) -> Void) {
    for (id, before) in scenes {
      var s = before
      f(&s)
      guard s.marks.count != before.marks.count || (s.say == nil) != (before.say == nil) else { continue }
      revision += 1
      scenes[id] = s.isEmpty ? nil : s
    }
  }

  public var windows: Set<UInt32> { Set(scenes.values.flatMap { $0.marks.map(\.mark.window) }) }
  /// The elements to ask, by mark. Asked by the caller, outside any lock: an app that hangs answers late.
  public var elements: [(id: Int, ask: () throws -> NoteSpot?)] {
    scenes.values.flatMap(\.marks).compactMap { p in if case .live(let ask) = p.mark.place { return (p.id, ask) }; return nil }
  }

  /// Where the elements said they are, on the desktop `desk` was read from.
  public mutating func found(_ spots: [Int: NoteSpot?], desk: NoteDesk) {
    for (key, scene) in scenes {
      for (i, p) in scene.marks.enumerated() {
        guard let spot = spots[p.id] else { continue }
        scenes[key]!.marks[i].spot = spot
        scenes[key]!.marks[i].origin = desk.windows.first { $0.id == p.mark.window }?.frame.origin
      }
    }
  }

  /// What to draw now, and how each mark stands.
  public mutating func draw(_ desk: NoteDesk) -> (drawing: NoteDrawing, showing: [Int: NoteShowing]) {
    var drawing = NoteDrawing(), showing: [Int: NoteShowing] = [:]
    visible = [:]
    for s in scenes.values.sorted(by: { $0.order < $1.order }) {
      var named = s.say != nil
      let name = s.agent.shownName
      if let say = s.say {
        let on = say.window.flatMap { w in desk.windows.first { $0.id == w } }.flatMap { desk.displays.display(for: $0.frame) } ?? desk.displays.main
        if let on { drawing.captions.append(.init(name: name, colour: s.agent.colour, text: say.text, display: on.id)) }
      }
      for p in s.marks {
        let state = Self.place(p.mark, spot: p.spot, readAt: p.origin, desk: desk)
        showing[p.id] = state
        guard case .shown(let rect) = state, let on = desk.displays.display(for: rect) else { continue }
        visible[p.id] = rect
        drawing.marks.append(.init(id: p.id, kind: p.mark.kind, rect: rect, text: p.mark.text, step: p.mark.step, colour: s.agent.colour,
                                   display: on.id, name: named ? nil : name))
        named = true
      }
    }
    let gone = Set(showing.filter { $0.value == .gone }.keys)
    if !gone.isEmpty { change { $0.marks.removeAll { gone.contains($0.id) } } }
    return (drawing, showing)
  }

  static func place(_ m: NoteMark, spot: NoteSpot?, readAt: CGPoint?, desk: NoteDesk) -> NoteShowing {
    guard let window = desk.windows.first(where: { $0.id == m.window })?.frame else { return .windowNotOnScreen }
    var rect: CGRect
    switch m.place {
    case .fixed(let r, let size):
      guard abs(size.width - window.width) <= 0.5, abs(size.height - window.height) <= 0.5 else { return .gone }
      rect = r.offsetBy(dx: window.minX, dy: window.minY)
    case .live:
      guard let spot else { return .outOfView }
      // The window may have moved since the element was asked: the mark moves with it until it is asked again.
      let dx = readAt.map { window.minX - $0.x } ?? 0, dy = readAt.map { window.minY - $0.y } ?? 0
      rect = spot.rect.offsetBy(dx: dx, dy: dy)
      if let clip = spot.clip?.offsetBy(dx: dx, dy: dy) {
        guard clip.contains(CGPoint(x: rect.midX, y: rect.midY)) else { return .outOfView }
        rect = rect.intersection(clip)
      }
    }
    let centre = CGPoint(x: rect.midX, y: rect.midY)
    guard desk.windows.contains(where: { m.homes.contains($0.id) && $0.frame.contains(centre) }) else { return .outOfView }
    guard let top = desk.windows.first(where: { $0.frame.contains(centre) }), m.homes.contains(top.id) else { return .covered }
    return .shown(rect)
  }
}
