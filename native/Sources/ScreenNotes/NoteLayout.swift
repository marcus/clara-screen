// Where labels, arrows and subtitles go. Pure geometry in global points, top left origin.
import Foundation
import ScreenCore

public enum NoteLayout {
  static let outlineGap: CGFloat = 6, pointRadius: CGFloat = 18, labelGap: CGFloat = 12, arrowReach: CGFloat = 64

  /// The shape drawn round a target. A bare point gets a small area of its own.
  public static func outline(_ target: CGRect) -> CGRect {
    target.width < 1 && target.height < 1 ? target.insetBy(dx: -pointRadius, dy: -pointRadius) : target.insetBy(dx: -outlineGap, dy: -outlineGap)
  }

  /// A label of `size` beside `shape`: the first side that has room in `room` and is clear of `taken`, else the side
  /// with the least in the way, moved inside the room. An arrow's label stands further off, so the arrow has a length.
  public static func label(_ size: CGSize, beside shape: CGRect, arrow: Bool, room: CGRect, taken: [CGRect]) -> CGRect {
    let gap = arrow ? arrowReach : labelGap, w = size.width, h = size.height
    let midY = shape.midY - h / 2, midX = shape.midX - w / 2
    var spots = [CGPoint(x: shape.minX - gap - w, y: midY), CGPoint(x: shape.maxX + gap, y: midY),
                 CGPoint(x: midX, y: shape.minY - gap - h), CGPoint(x: midX, y: shape.maxY + gap)]
    if arrow {
      // Off a corner first: a slanted arrow is easier to follow than one along a row of controls.
      let up = shape.minY - gap - h, left = shape.minX - gap * 0.8 - w, right = shape.maxX + gap * 0.8, down = shape.maxY + gap
      spots = [CGPoint(x: left, y: up), CGPoint(x: right, y: up), CGPoint(x: left, y: down), CGPoint(x: right, y: down)] + spots
    }
    func blocked(_ r: CGRect) -> CGFloat {
      (taken + [shape]).reduce(0) { let o = $1.intersection(r); return $0 + (o.isNull ? 0 : o.width * o.height) }
    }
    let rects = spots.map { CGRect(origin: $0, size: size) }
    if let free = rects.first(where: { room.contains($0) && blocked($0) == 0 }) { return free }
    let moved = rects.map { r in
      CGRect(x: max(room.minX, min(r.minX, room.maxX - w)), y: max(room.minY, min(r.minY, room.maxY - h)), width: w, height: h)
    }
    return moved.min { blocked($0) < blocked($1) } ?? CGRect(origin: room.origin, size: size)
  }

  public struct Arrow: Equatable { public let from: CGPoint, bend: CGPoint, to: CGPoint, wings: [CGPoint] }

  /// A bent arrow from the edge of `label` to the edge of `shape`.
  public static func arrow(from label: CGRect, to shape: CGRect) -> Arrow {
    let a = CGPoint(x: label.midX, y: label.midY), b = CGPoint(x: shape.midX, y: shape.midY)
    let from = edge(of: label.insetBy(dx: -4, dy: -4), toward: b), to = edge(of: shape.insetBy(dx: -3, dy: -3), toward: a)
    let dx = to.x - from.x, dy = to.y - from.y
    let side: CGFloat = dx * dy >= 0 ? -0.16 : 0.16   // bows upward, away from what the arrow crosses
    let bend = CGPoint(x: (from.x + to.x) / 2 - dy * side, y: (from.y + to.y) / 2 + dx * side)
    let angle = atan2(to.y - bend.y, to.x - bend.x)
    let wings = [CGFloat.pi * 5 / 6, -CGFloat.pi * 5 / 6].map { CGPoint(x: to.x + 14 * cos(angle + $0), y: to.y + 14 * sin(angle + $0)) }
    return Arrow(from: from, bend: bend, to: to, wings: wings)
  }

  /// Where the line from the middle of `r` toward `p` leaves `r`.
  static func edge(of r: CGRect, toward p: CGPoint) -> CGPoint {
    let dx = p.x - r.midX, dy = p.y - r.midY
    guard dx != 0 || dy != 0 else { return CGPoint(x: r.midX, y: r.minY) }
    let t = min(dx == 0 ? .infinity : r.width / 2 / abs(dx), dy == 0 ? .infinity : r.height / 2 / abs(dy))
    return CGPoint(x: r.midX + dx * t, y: r.midY + dy * t)
  }

  /// Subtitles stacked upward from the bottom of a display's room, the first given lowest. When one would cover what
  /// a mark points at, the stack goes to the top instead.
  public static func captions(_ sizes: [CGSize], room: CGRect, clearOf shapes: [CGRect]) -> [CGRect] {
    func stack(_ start: CGFloat, _ up: Bool) -> [CGRect] {
      var y = start
      return sizes.map { s in
        let r = CGRect(x: room.midX - s.width / 2, y: up ? y - s.height : y, width: s.width, height: s.height)
        y += (up ? -1 : 1) * (s.height + 10)
        return r
      }
    }
    let low = stack(room.maxY - 40, true)
    guard low.contains(where: { r in shapes.contains { $0.intersects(r) } }) else { return low }
    let high = stack(room.minY + 90, false)   // under the place of the foreground prompt
    return high.contains(where: { r in shapes.contains { $0.intersects(r) } }) ? low : high
  }
}
