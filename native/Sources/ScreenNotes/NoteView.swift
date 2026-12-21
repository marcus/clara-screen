// The drawing: one clear, click-through panel for each display that has something on it.
import AppKit
import ScreenCore

private func colour(_ hex: String) -> NSColor {
  let s = hex.hasPrefix("#") ? String(hex.dropFirst()) : hex
  guard s.count == 6, let v = UInt32(s, radix: 16) else { return .systemPink }
  return NSColor(srgbRed: CGFloat((v >> 16) & 0xff) / 255, green: CGFloat((v >> 8) & 0xff) / 255, blue: CGFloat(v & 0xff) / 255, alpha: 1)
}

final class NoteView: NSView {
  private static let sayFont = NSFont.systemFont(ofSize: 21, weight: .medium), nameFont = NSFont.systemFont(ofSize: 12, weight: .semibold)
  private static let labelFont = NSFont.systemFont(ofSize: 14, weight: .semibold)
  private struct Label { let text: NSAttributedString, rect: CGRect }
  private var captions: [Label] = [], marks: [(mark: NoteDrawing.Mark, shape: CGRect, label: Label?, tail: CGRect)] = []
  private var origin = CGPoint.zero

  override var isFlipped: Bool { true }

  func show(captions said: [NoteDrawing.Caption], marks drawn: [NoteDrawing.Mark], frame: CGRect, room: CGRect) {
    origin = frame.origin
    let shapes = drawn.map { NoteLayout.outline($0.rect) }
    let texts = said.map { Self.say($0) }
    let sizes = texts.map { Self.size($0, width: min(860, room.width * 0.7), pad: CGSize(width: 22, height: 12)) }
    let rects = NoteLayout.captions(sizes, room: room, clearOf: shapes)
    captions = zip(texts, rects).map(Label.init)
    var taken = shapes + rects
    marks = zip(drawn, shapes).map { mark, shape in
      let text = Self.label(mark)
      let size = text.map { Self.size($0, width: 300, pad: CGSize(width: 11, height: 6)) } ?? CGSize(width: 8, height: 8)
      let at = NoteLayout.label(size, beside: shape, arrow: mark.kind == .arrow, room: room.insetBy(dx: 8, dy: 8), taken: taken)
      if text != nil { taken.append(at) }
      return (mark, shape, text.map { Label(text: $0, rect: at) }, at)
    }
    needsDisplay = true
  }

  override func draw(_ dirty: NSRect) {
    let t = NSAffineTransform(); t.translateX(by: -origin.x, yBy: -origin.y); t.concat()
    // Every line first, then the words and numbers: one mark's line never runs through another's label.
    for m in marks { outline(m.mark, shape: m.shape, tail: m.tail) }
    for m in marks { words(m.mark, shape: m.shape, label: m.label, tail: m.tail) }
    for c in captions {
      NSColor(white: 0.06, alpha: 0.92).setFill()
      NSBezierPath(roundedRect: c.rect, xRadius: 14, yRadius: 14).fill()
      c.text.draw(with: c.rect.insetBy(dx: 22, dy: 12), options: [.usesLineFragmentOrigin])
    }
  }

  private func outline(_ mark: NoteDrawing.Mark, shape: CGRect, tail: CGRect) {
    let tint = colour(mark.colour), point = mark.rect.width < 1 && mark.rect.height < 1
    if mark.kind == .circle {
      // A ring that holds the whole of its target, not one that cuts its corners.
      let ring = point ? shape : shape.insetBy(dx: -shape.width * 0.1 - 2, dy: -shape.height * 0.2 - 2)
      stroke(NSBezierPath(ovalIn: ring), tint)
    } else if !(mark.kind == .arrow && point) {
      stroke(NSBezierPath(roundedRect: shape, xRadius: 9, yRadius: 9), tint)
    }
    if mark.kind == .arrow {
      let a = NoteLayout.arrow(from: tail, to: point ? mark.rect : shape), p = NSBezierPath()
      p.move(to: a.from); p.curve(to: a.to, controlPoint: a.bend)
      p.move(to: a.wings[0]); p.line(to: a.to); p.line(to: a.wings[1])
      stroke(p, tint)
    }
  }

  private func words(_ mark: NoteDrawing.Mark, shape: CGRect, label: Label?, tail: CGRect) {
    let tint = colour(mark.colour)
    if let label {
      tint.setFill()
      NSBezierPath(roundedRect: label.rect, xRadius: 8, yRadius: 8).fill()
      label.text.draw(with: label.rect.insetBy(dx: 11, dy: 6), options: [.usesLineFragmentOrigin])
    }
    if let step = mark.step {
      // An arrow's number goes where the arrow starts, clear of its head.
      let badge = mark.kind == .arrow ? CGPoint(x: tail.minX - 8, y: tail.midY) : CGPoint(x: shape.minX, y: shape.minY)
      let r = CGRect(x: badge.x - 13, y: badge.y - 13, width: 26, height: 26)
      NSColor.white.setFill(); NSBezierPath(ovalIn: r.insetBy(dx: -2, dy: -2)).fill()
      tint.setFill(); NSBezierPath(ovalIn: r).fill()
      let n = NSAttributedString(string: String(step), attributes: [.font: Self.labelFont, .foregroundColor: NSColor.white]), s = n.size()
      n.draw(at: CGPoint(x: r.midX - s.width / 2, y: r.midY - s.height / 2))
    }
  }

  /// In the agent's colour on a white edge, so it reads on any background.
  private func stroke(_ p: NSBezierPath, _ tint: NSColor) {
    p.lineCapStyle = .round; p.lineJoinStyle = .round
    NSColor.white.withAlphaComponent(0.9).setStroke(); p.lineWidth = 7; p.stroke()
    tint.setStroke(); p.lineWidth = 3.5; p.stroke()
  }

  private static func style(_ alignment: NSTextAlignment) -> NSParagraphStyle {
    let p = NSMutableParagraphStyle(); p.alignment = alignment; p.lineBreakMode = .byWordWrapping
    return p
  }
  private static func say(_ c: NoteDrawing.Caption) -> NSAttributedString {
    let tint = colour(c.colour).blended(withFraction: 0.5, of: .white) ?? .white
    let s = NSMutableAttributedString(string: c.name + "\n", attributes: [.font: nameFont, .foregroundColor: tint, .paragraphStyle: style(.center)])
    s.append(NSAttributedString(string: c.text, attributes: [.font: sayFont, .foregroundColor: NSColor.white, .paragraphStyle: style(.center)]))
    return s
  }
  private static func label(_ m: NoteDrawing.Mark) -> NSAttributedString? {
    guard m.name != nil || m.text != nil else { return nil }
    let s = NSMutableAttributedString()
    if let name = m.name {
      s.append(NSAttributedString(string: name + (m.text == nil ? "" : "\n"), attributes: [.font: nameFont, .foregroundColor: NSColor.white.withAlphaComponent(0.85), .paragraphStyle: style(.left)]))
    }
    if let text = m.text { s.append(NSAttributedString(string: text, attributes: [.font: labelFont, .foregroundColor: NSColor.white, .paragraphStyle: style(.left)])) }
    return s
  }
  private static func size(_ s: NSAttributedString, width: CGFloat, pad: CGSize) -> CGSize {
    let b = s.boundingRect(with: CGSize(width: width - pad.width * 2, height: 2000), options: [.usesLineFragmentOrigin])
    return CGSize(width: ceil(b.width) + pad.width * 2, height: ceil(b.height) + pad.height * 2)
  }
}

/// The panels. Main thread only.
final class NotePanels {
  private var panels: [UInt32: (panel: NSPanel, view: NoteView)] = [:]
  private var last: NoteDrawing?, lastDisplays: [Display] = [], lastRoom: [UInt32: CGRect] = [:]
  private let made: (Int) -> Void
  init(made: @escaping (Int) -> Void) { self.made = made }

  func show(_ drawing: NoteDrawing, displays: DisplayMap, room: [UInt32: CGRect], inRecordings: Bool) {
    for p in panels.values where (p.panel.sharingType == .readOnly) != inRecordings { p.panel.sharingType = inRecordings ? .readOnly : .none }
    guard drawing != last || displays.displays != lastDisplays || room != lastRoom else { return }
    last = drawing; lastDisplays = displays.displays; lastRoom = room
    for id in panels.keys where displays.display(id: id) == nil { panels.removeValue(forKey: id)?.panel.orderOut(nil) }
    for d in displays.displays {
      let captions = drawing.captions.filter { $0.display == d.id }, marks = drawing.marks.filter { $0.display == d.id }
      if captions.isEmpty, marks.isEmpty { panels[d.id]?.panel.orderOut(nil); continue }
      let p = panels[d.id] ?? make(inRecordings)
      panels[d.id] = p
      p.panel.setFrame(displays.cocoa(d.frame), display: false)
      p.view.show(captions: captions, marks: marks, frame: d.frame, room: room[d.id] ?? d.frame)
      p.panel.orderFrontRegardless()
    }
  }

  private func make(_ inRecordings: Bool) -> (NSPanel, NoteView) {
    let p = NSPanel(contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
    p.isOpaque = false; p.backgroundColor = .clear; p.hasShadow = false
    p.ignoresMouseEvents = true
    // Just under the foreground prompt and the stopped banner: a note never covers a question to the person.
    p.level = NSWindow.Level(rawValue: NSWindow.Level.screenSaver.rawValue - 1)
    p.sharingType = inRecordings ? .readOnly : .none
    p.isReleasedWhenClosed = false; p.hidesOnDeactivate = false
    p.collectionBehavior = [.canJoinAllSpaces, .stationary, .fullScreenAuxiliary, .ignoresCycle]
    let v = NoteView()
    p.contentView = v
    made(p.windowNumber)
    return (p, v)
  }
}
