// What an agent asks to have shown to the person: a subtitle, and marks that point at things in a window.
// Notes are drawing and nothing else. They send no input, hold no window and take no focus. ScreenCore, which does
// those things, never imports this module: the app hands it requests and where things are (NotesHost).
import Foundation
import ScreenCore

public struct NoteRequest {
  public enum Kind: String, CaseIterable, Sendable { case box, circle, arrow }
  /// Where a mark goes: an act's target, or a rectangle in window points.
  public enum Anchor: Equatable { case target(Target), region(CGRect) }
  public struct Mark: Equatable {
    public let kind: Kind, anchor: Anchor, text: String?, step: Int?
  }

  public static let maxSay = 200, maxLabel = 80, maxMarks = 12, maxStep = 99
  public static let longest: TimeInterval = 600, marksFor: TimeInterval = 60

  /// nil leaves the agent's subtitle as it is, and an empty text takes it down.
  public let say: String?
  /// nil leaves the agent's marks as they are, and an empty list takes them down.
  public let marks: [Mark]?
  public let window: UInt32?
  public let generation: Int?
  public let seconds: TimeInterval?

  public static func parse(_ r: Request) throws -> NoteRequest {
    let clear = try r.flag("clear", default: false)
    if clear, r.raw["say"] != nil || r.raw["marks"] != nil { throw bad("clear goes without say and marks") }
    let window = r.windowID("window")
    if r.raw["window"] != nil, window == nil { throw bad("window must be a window number") }
    var seconds: TimeInterval?
    if r.raw["seconds"] != nil {
      guard let s = r.double("seconds"), s >= 1, s <= longest else { throw bad("seconds is from 1 to \(Int(longest))") }
      seconds = s
    }
    var say: String? = clear ? "" : nil
    if r.raw["say"] != nil { say = try text(r.raw["say"], "say", limit: maxSay) }
    var marks: [Mark]? = clear ? [] : nil
    if r.raw["marks"] != nil {
      guard let list = r.raw["marks"] as? [JSON], list.count <= maxMarks else { throw bad("marks is a list of at most \(maxMarks) marks") }
      marks = try list.enumerated().map { try mark($1, "marks[\($0)]") }
      if !list.isEmpty, window == nil { throw bad("marks need the window they are in") }
    }
    guard say != nil || marks != nil else { throw bad("a note needs say, marks or clear") }
    return NoteRequest(say: say, marks: marks, window: window, generation: r.int("generation"), seconds: seconds)
  }

  /// A subtitle stays up for about as long as it takes to read.
  public static func readingTime(_ text: String) -> TimeInterval { min(20, max(4, 2 + Double(text.count) / 14)) }

  private static func mark(_ o: JSON, _ at: String) throws -> Mark {
    let r = Request(o)
    guard let kind = r.string("kind").flatMap(Kind.init) else {
      throw bad("\(at).kind is one of \(Kind.allCases.map(\.rawValue).joined(separator: ", "))")
    }
    let anchor: Anchor
    switch (o["target"], o["region"]) {
    case (let t?, nil):
      guard let target = Target.parse(t) else { throw bad("\(at).target is {ref} or {point}") }
      if case .point(let p) = target, !(p.x.isFinite && p.y.isFinite) { throw bad("\(at).target needs finite coordinates") }
      anchor = .target(target)
    case (nil, let g?):
      guard let rect = parseRect(g), [rect.minX, rect.minY, rect.width, rect.height].allSatisfy(\.isFinite), rect.width >= 1, rect.height >= 1 else {
        throw bad("\(at).region is {x, y, width, height} in window points")
      }
      anchor = .region(rect)
    default: throw bad("\(at) needs a target or a region, one of the two")
    }
    var step: Int?
    if o["step"] != nil {
      guard let n = r.int("step"), Double(n) == r.double("step"), (1...maxStep).contains(n) else { throw bad("\(at).step is from 1 to \(maxStep)") }
      step = n
    }
    let label = o["text"] == nil ? nil : try text(o["text"], "\(at).text", limit: maxLabel)
    return Mark(kind: kind, anchor: anchor, text: label.flatMap { $0.isEmpty ? nil : $0 }, step: step)
  }

  private static func text(_ v: Any?, _ key: String, limit: Int) throws -> String {
    guard let s = v as? String else { throw bad("\(key) is a text") }
    let clean = plain(s)
    // Said, not cut: half a sentence on the screen reads like the whole of it.
    guard clean.count <= limit else { throw bad("\(key) is \(clean.count) characters and takes at most \(limit)") }
    return clean
  }

  /// One line of what can be seen: runs of space are one space, and characters that would reorder or hide the text
  /// (controls, direction marks) are left out. The joiner that emoji are built with stays.
  public static func plain(_ s: String) -> String {
    var out = String.UnicodeScalarView(), gap = false
    for scalar in s.unicodeScalars {
      if scalar.properties.isWhitespace { gap = !out.isEmpty; continue }
      switch scalar.properties.generalCategory {
      case .format where scalar.value == 0x200D: break
      case .control, .format, .surrogate, .privateUse, .unassigned: continue
      default: break
      }
      if gap { out.append(" "); gap = false }
      out.append(scalar)
    }
    return String(out)
  }

  private static func bad(_ s: String) -> ScreenError { ScreenError(.badRequest, s) }
}
