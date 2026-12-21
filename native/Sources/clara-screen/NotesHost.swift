// What the notes module is given of the desktop, and the `note` request. This file and the calls to `notes` in
// App.swift are all that ties the helper to ScreenNotes.
import AppKit
import ScreenCore
import ScreenNotes

extension NotesHost {
  static let helper = NotesHost(
    desk: { named in
      let displays = Displays.current(offMain: true), frames = Windows.displayFrames(), reads = Windows.Reads()
      let windows = Windows.raw([.optionOnScreenOnly, .excludeDesktopElements]).filter {
        $0.alpha > 0 && (named.contains($0.id) || Windows.isAppWindow($0, displays: frames, bundle: reads.bundle))
      }
      return NoteDesk(displays: displays, room: Displays.visibleFrames().mapValues(displays.cocoa), windows: windows.map { .init(id: $0.id, frame: $0.frame) })
    },
    exists: { Windows.info($0) != nil },
    visible: { UserDefaults.standard.object(forKey: PreferencesState.notesVisible) as? Bool ?? true },
    inRecordings: { UserDefaults.standard.bool(forKey: PreferencesState.inRecordings) },
    madePanel: { Windows.notePassThrough($0) })
}

extension Helper {
  /// Shows the person a subtitle, marks, or both. No lease and no input: any agent the window is not hidden from may point at it.
  func note(_ r: Request) throws -> JSON {
    guard leases.armed else { throw ScreenError(.stopped, "screen control is stopped") }
    guard !Session.shared.locked else { throw ScreenError(.locked, "the screen is locked or asleep") }
    let agent = try r.require(Agent.parse(r.raw["agent"]), "agent")
    let ask = try NoteRequest.parse(r)
    var marks: [NoteMark]?
    if let id = ask.window {
      guard let w = Windows.info(id, systemChrome: try r.systemChrome()) else { throw ScreenError(.noWindow, "window \(id) is gone") }
      if hiddenApps.contains(w.bundle) { throw ScreenError(.hiddenApp, "\(w.app) is hidden from agents") }
      if w.minimized { throw ScreenError(.minimized, "window \(id) is minimized; restore it to point at it") }
      marks = try ask.marks?.map { try mark($0, in: w, generation: ask.generation) }
    } else { marks = ask.marks.map { _ in [] } }
    guard let showing = notes.show(agent: agent, say: ask.say, marks: marks, window: ask.window, seconds: ask.seconds) else {
      return ["shown": false, "reason": "notes_off"]
    }
    // A stop that came while this was on its way took down what was up then, and this went up after it.
    guard leases.armed else { notes.clear(); throw ScreenError(.stopped, "screen control is stopped") }
    return ["shown": true, "marks": showing.map(\.json)]
  }

  private func mark(_ m: NoteRequest.Mark, in w: WindowInfo, generation: Int?) throws -> NoteMark {
    func fixed(_ rect: CGRect) throws -> NoteMark {
      let current = refs.observe(w.id, size: w.frame.size).generation
      if let generation, generation != current { throw ScreenError(.staleGeneration, "window \(w.id) is at generation \(current), not \(generation); look again") }
      guard CGRect(origin: .zero, size: w.frame.size).contains(CGPoint(x: rect.midX, y: rect.midY)) else {
        throw ScreenError(.badRequest, "a mark at \(Int(rect.midX)),\(Int(rect.midY)) is outside the window (\(Int(w.frame.width))×\(Int(w.frame.height)))")
      }
      return NoteMark(kind: m.kind, text: m.text, step: m.step, window: w.id, place: .fixed(rect, size: w.frame.size))
    }
    switch m.anchor {
    case .region(let r): return try fixed(r)
    case .target(.point(let p)): return try fixed(CGRect(origin: p, size: .zero))
    case .target(.ref(let ref)):
      guard AXIsProcessTrusted() else { throw ScreenError(.noGrant, "Accessibility is not granted") }
      refs.observe(w.id, size: w.frame.size)
      let e = try refs.entry(ref, window: w.id, generation: generation).element.e
      guard AX.frame(e) != nil else { throw ScreenError(.staleRef, "\(ref) has no position in the window; read it again") }
      let home = AX.element(AX.attr(e, kAXWindowAttribute)).flatMap(AX.windowID), area = scrollArea(of: e)
      return NoteMark(kind: m.kind, text: m.text, step: m.step, window: w.id, homes: home.map { [$0] } ?? []) {
        AX.frame(e).map { NoteSpot(rect: $0, clip: area.flatMap { AX.frame($0) }) }
      }
    }
  }

  /// The nearest scrolling area round an element: a row scrolled out of its list is still inside the window's frame.
  private func scrollArea(of e: AXUIElement) -> AXUIElement? {
    var up = AX.element(AX.attr(e, kAXParentAttribute))
    for _ in 0..<40 {
      guard let el = up, let role = AX.attr(el, kAXRoleAttribute) as? String, role != kAXWindowRole else { return nil }
      if role == kAXScrollAreaRole { return el }
      up = AX.element(AX.attr(el, kAXParentAttribute))
    }
    return nil
  }
}

private extension NoteMark {
  init(kind: NoteRequest.Kind, text: String?, step: Int?, window: UInt32, homes: Set<UInt32>, live: @escaping () -> NoteSpot?) {
    self.init(kind: kind, text: text, step: step, window: window, homes: homes, place: .live(live))
  }
}
