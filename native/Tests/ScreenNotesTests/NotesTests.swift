import XCTest
import ScreenCore
@testable import ScreenNotes

final class NotesTests: XCTestCase {
  private let pane = Agent(id: "a", name: "Pane", colour: "#cf2f6f"), other = Agent(id: "b", name: "Reed", colour: "#007c8e")
  private let screen = Display(id: 1, frame: CGRect(x: 0, y: 0, width: 1440, height: 900), scale: 2, main: true)
  private func desk(_ windows: [(UInt32, CGRect)]) -> NoteDesk {
    NoteDesk(displays: DisplayMap([screen]), windows: windows.map { .init(id: $0.0, frame: $0.1) })
  }
  private let frame = CGRect(x: 100, y: 100, width: 600, height: 400)
  private func fixed(_ r: CGRect = CGRect(x: 50, y: 60, width: 80, height: 30), text: String? = nil) -> NoteMark {
    NoteMark(kind: .box, text: text, window: 7, place: .fixed(r, size: frame.size))
  }

  private func parse(_ raw: JSON) throws -> NoteRequest { try NoteRequest.parse(Request(raw)) }
  private func refused(_ raw: JSON, line: UInt = #line) {
    XCTAssertThrowsError(try parse(raw), line: line) { XCTAssertEqual(($0 as? ScreenError)?.code, .badRequest, line: line) }
  }

  func testARequestIsReadWholeOrRefused() throws {
    let r = try parse(["say": "  Press\n Save\u{202E} ", "window": 7, "seconds": 30, "marks": [
      ["kind": "arrow", "target": ["ref": "e4"], "text": "Here", "step": 2], ["kind": "circle", "region": ["x": 1, "y": 2, "width": 30, "height": 40]],
    ]])
    XCTAssertEqual(r.say, "Press Save")
    XCTAssertEqual(r.marks, [.init(kind: .arrow, anchor: .target(.ref("e4")), text: "Here", step: 2),
                             .init(kind: .circle, anchor: .region(CGRect(x: 1, y: 2, width: 30, height: 40)), text: nil, step: nil)])
    let clear = try parse(["clear": true])
    XCTAssertEqual(clear.say, ""); XCTAssertEqual(clear.marks, [])
    XCTAssertNil(try parse(["say": "x"]).marks, "a subtitle leaves the marks as they are")
    let point: JSON = ["kind": "box", "target": ["point": ["x": 1, "y": 1]]]
    refused([:]); refused(["marks": [point]]); refused(["say": String(repeating: "a", count: 201)]); refused(["say": "x", "seconds": 0])
    refused(["clear": true, "say": "x"]); refused(["window": 7, "marks": [["kind": "star", "target": ["ref": "e1"]]]])
    refused(["window": 7, "marks": [["kind": "box"]]]); refused(["window": 7, "marks": Array(repeating: point, count: 13)])
    refused(["window": 7, "marks": [["kind": "box", "target": ["ref": "e1"], "step": 1.5]]])
  }

  func testNotesReplaceTheAgentsOwnAndExpire() {
    var b = NoteBoard()
    b.put(agent: pane, say: "One", marks: [fixed()], window: 7, seconds: nil, now: 0)
    b.put(agent: other, say: "Two", marks: nil, window: nil, seconds: 100, now: 0)
    b.put(agent: pane, say: "Three", marks: nil, window: nil, seconds: nil, now: 1)
    let d = desk([(7, frame)])
    let up = b.draw(d).drawing
    XCTAssertEqual(up.captions.map(\.text), ["Three", "Two"], "each agent keeps its place in the stack")
    XCTAssertEqual(up.marks.map(\.rect), [CGRect(x: 150, y: 160, width: 80, height: 30)])
    XCTAssertNil(up.marks[0].name, "the subtitle already says whose it is")
    b.expire(now: 20)
    XCTAssertEqual(b.draw(d).drawing.marks.first?.name, "Pane", "a mark with no subtitle beside it says whose it is")
    XCTAssertEqual(b.draw(d).drawing.captions.map(\.name), ["Reed"])
    b.expire(now: 61); XCTAssertTrue(b.draw(d).drawing.marks.isEmpty)
    b.clear(agent: "a"); XCTAssertFalse(b.isEmpty)
    let before = b.revision
    b.clear(); XCTAssertTrue(b.isEmpty); XCTAssertGreaterThan(b.revision, before)
  }

  func testAFixedMarkFollowsItsWindowAndNothingElse() {
    var b = NoteBoard()
    let id = b.put(agent: pane, say: nil, marks: [fixed()], window: 7, seconds: nil, now: 0)[0]
    func state(_ windows: [(UInt32, CGRect)]) -> NoteShowing? { b.draw(desk(windows)).showing[id] }
    XCTAssertEqual(state([(7, frame.offsetBy(dx: 10, dy: 0))]), .shown(CGRect(x: 160, y: 160, width: 80, height: 30)))
    XCTAssertEqual(state([(8, CGRect(x: 0, y: 0, width: 300, height: 300)), (7, frame)]), .covered)
    XCTAssertEqual(state([(7, frame), (8, CGRect(x: 0, y: 0, width: 300, height: 300))]), .shown(CGRect(x: 150, y: 160, width: 80, height: 30)))
    XCTAssertEqual(state([]), .windowNotOnScreen)
    b.scrolled(window: 8); XCTAssertFalse(b.isEmpty)
    XCTAssertEqual(state([(7, frame.insetBy(dx: 5, dy: 0))]), .gone)
    XCTAssertTrue(b.isEmpty, "after a resize it would point at something else")
    b.put(agent: pane, say: nil, marks: [fixed()], window: 7, seconds: nil, now: 0)
    b.scrolled(window: 7); XCTAssertTrue(b.isEmpty)
  }

  func testAnElementsMarkFollowsTheElement() {
    var b = NoteBoard()
    let mark = NoteMark(kind: .arrow, window: 7, homes: [9], place: .live({ nil }))
    let id = b.put(agent: pane, say: nil, marks: [mark], window: 7, seconds: nil, now: 0)[0]
    let spot = CGRect(x: 200, y: 200, width: 60, height: 20), list = CGRect(x: 100, y: 150, width: 600, height: 200)
    func state(_ s: NoteSpot?, _ windows: [(UInt32, CGRect)]) -> NoteShowing? { let d = desk(windows); b.found([id: s], desk: d); return b.draw(d).showing[id] }
    XCTAssertEqual(state(NoteSpot(rect: spot, clip: list), [(7, frame)]), .shown(spot))
    b.scrolled(window: 7); XCTAssertFalse(b.isEmpty)
    XCTAssertEqual(b.draw(desk([(7, frame.offsetBy(dx: 30, dy: 5))])).showing[id], .shown(spot.offsetBy(dx: 30, dy: 5)), "it moves with the window until the element is asked again")
    XCTAssertEqual(state(NoteSpot(rect: spot.offsetBy(dx: 0, dy: -90), clip: list), [(7, frame)]), .outOfView, "scrolled out of its list, though inside the window")
    XCTAssertEqual(state(nil, [(7, frame)]), .outOfView)
    XCTAssertEqual(state(NoteSpot(rect: spot), [(9, frame), (7, frame)]), .shown(spot), "a sheet of the window that holds the element does not cover it")
    XCTAssertEqual(state(NoteSpot(rect: spot), [(8, frame), (7, frame)]), .covered)
  }

  /// The controller on a desktop without displays, so that nothing is drawn.
  private func controller(exists: @escaping () -> Bool = { true }, looked: @escaping (Set<UInt32>) -> Void = { _ in }) -> Notes {
    let windows = [NoteDesk.Window(id: 7, frame: frame)]
    return Notes(host: NotesHost(desk: { looked($0); return NoteDesk(displays: DisplayMap([]), windows: exists() ? windows : []) },
                                 exists: { _ in exists() }, visible: { true }, inRecordings: { false }, madePanel: { _ in }))
  }

  func testAClosedWindowsMarkIsDrawnAway() {
    let lock = NSLock(), away = expectation(description: "the desktop is drawn without the mark")
    var open = true, done = false
    let notes = controller(exists: { lock.withLock { open } }) { named in
      if named.isEmpty, lock.withLock({ () -> Bool in defer { done = true }; return !open && !done }) { away.fulfill() }
    }
    _ = notes.show(agent: pane, say: nil, marks: [fixed()], window: 7, seconds: nil)
    lock.withLock { open = false }
    wait(for: [away], timeout: 5)
  }

  func testAnAgentsNoteWaitsForNoOtherAgentsApp() {
    let notes = controller(), lock = NSLock()
    var asked = 0
    let slow = NoteMark(kind: .box, window: 7, place: .live({ lock.withLock { asked += 1 }; return nil }))
    _ = notes.show(agent: other, say: nil, marks: [slow], window: 7, seconds: nil)
    XCTAssertEqual(lock.withLock { asked }, 1)
    _ = notes.show(agent: pane, say: "Hello", marks: nil, window: nil, seconds: nil)
    XCTAssertEqual(lock.withLock { asked }, 1)
    notes.clear()
  }

  func testAClickOnTheTargetTakesTheMarkDown() {
    var b = NoteBoard()
    let point = NoteMark(kind: .arrow, window: 7, place: .fixed(CGRect(x: 300, y: 300, width: 0, height: 0), size: frame.size))
    b.put(agent: pane, say: nil, marks: [fixed(), point], window: 7, seconds: nil, now: 0)
    _ = b.draw(desk([(7, frame)]))
    b.clicked(at: CGPoint(x: 600, y: 450)); XCTAssertEqual(b.draw(desk([(7, frame)])).drawing.marks.count, 2)
    b.clicked(at: CGPoint(x: 405, y: 395)); XCTAssertEqual(b.draw(desk([(7, frame)])).drawing.marks.map(\.kind), [.box])
    _ = b.draw(desk([(8, frame), (7, frame)]))
    b.clicked(at: CGPoint(x: 160, y: 170)); XCTAssertFalse(b.isEmpty, "a click on what covers the mark is no click on its target")
    _ = b.draw(desk([(7, frame)]))
    b.clicked(at: CGPoint(x: 160, y: 170)); XCTAssertTrue(b.isEmpty)
  }

  func testLabelsStayInTheRoomAndOffTheTarget() {
    let room = CGRect(x: 0, y: 0, width: 1000, height: 700), size = CGSize(width: 160, height: 30)
    for shape in [CGRect(x: 0, y: 0, width: 90, height: 40), CGRect(x: 900, y: 650, width: 95, height: 45), CGRect(x: 450, y: 300, width: 100, height: 40)] {
      for arrow in [false, true] {
        let r = NoteLayout.label(size, beside: shape, arrow: arrow, room: room, taken: [])
        XCTAssertTrue(room.contains(r)); XCTAssertFalse(r.intersects(shape))
        let second = NoteLayout.label(size, beside: shape, arrow: arrow, room: room, taken: [r])
        XCTAssertFalse(second.intersects(r)); XCTAssertFalse(second.intersects(shape))
        XCTAssertFalse(shape.contains(NoteLayout.arrow(from: r, to: shape).to))
      }
    }
    XCTAssertTrue(room.contains(NoteLayout.label(size, beside: room, arrow: false, room: room, taken: [])), "a target as large as the screen")
  }

  func testSubtitlesStackAndMakeWayForAMark() {
    let room = CGRect(x: 0, y: 25, width: 1440, height: 800), sizes = [CGSize(width: 400, height: 60), CGSize(width: 300, height: 60)]
    let low = NoteLayout.captions(sizes, room: room, clearOf: [])
    XCTAssertEqual(low.map(\.maxY), [785, 715]); XCTAssertEqual(low.map(\.midX), [720, 720])
    XCTAssertLessThan(NoteLayout.captions(sizes, room: room, clearOf: [CGRect(x: 700, y: 760, width: 40, height: 20)])[1].maxY, 300)
  }
}
