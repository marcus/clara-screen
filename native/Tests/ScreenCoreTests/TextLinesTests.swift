import CoreGraphics
import Foundation
import XCTest
@testable import ScreenCore

/// Text read from a picture of a window: boxes in window points, reading order, a line cut where a grid line
/// crosses it, and look-alike letters. The content is a ferry timetable drawn as a grid.
final class TextLinesTests: XCTestCase {
  typealias Line = TextLines.Line
  typealias Word = TextLines.Word

  // MARK: boxes

  func testARecognizedBoxIsMeasuredFromTheTopLeftInPixels() {
    // A quarter of the way in, a tenth of the way up from the bottom, in a 400 x 200 picture.
    let box = TextLines.pixels(CGRect(x: 0.25, y: 0.1, width: 0.5, height: 0.2), width: 400, height: 200)
    XCTAssertEqual(box, CGRect(x: 100, y: 140, width: 200, height: 40))
  }

  func testAPlaceIsInWindowPointsOfThePartThatWasRead() {
    // The whole 600 x 400 point window at two pixels a point.
    let whole = TextLines.place(CGRect(x: 100, y: 140, width: 200, height: 40), picture: (1200, 800), region: CGRect(x: 0, y: 0, width: 600, height: 400))
    XCTAssertEqual([whole.x, whole.y, whole.width, whole.height], [50, 70, 100, 20])
    // A part that starts at (120, 300): the same pixels are that much further into the window.
    let part = TextLines.place(CGRect(x: 100, y: 140, width: 200, height: 40), picture: (800, 200), region: CGRect(x: 120, y: 300, width: 400, height: 100))
    XCTAssertEqual([part.x, part.y, part.width, part.height], [170, 370, 100, 20])
    // Edges round on their own, and a hairline is still a point wide.
    let thin = TextLines.place(CGRect(x: 10.4, y: 3, width: 0.3, height: 0.2), picture: (100, 100), region: CGRect(x: 0, y: 0, width: 100, height: 100))
    XCTAssertEqual([thin.x, thin.y, thin.width, thin.height], [10, 3, 1, 1])
    // One pixel a point and a picture downscaled to fit: the box is scaled back up.
    let small = TextLines.place(CGRect(x: 30, y: 12, width: 40, height: 8), picture: (300, 100), region: CGRect(x: 0, y: 0, width: 1200, height: 400))
    XCTAssertEqual([small.x, small.y, small.width, small.height], [120, 48, 160, 32])
  }

  func testAReplyRowIsTextBoxAndConfidence() throws {
    let lines = [Line("07:40", CGRect(x: 100, y: 140, width: 200, height: 40), confidence: 0.3), Line("Sat \"only\"", CGRect(x: 0, y: 0, width: 20, height: 10))]
    let rows = TextLines.rows(lines, picture: (1200, 800), region: CGRect(x: 0, y: 0, width: 600, height: 400))
    // As it goes over the socket: a list for each line, and 0.3 written as 0.3.
    let wire = String(decoding: try JSONSerialization.data(withJSONObject: rows), as: UTF8.self)
    XCTAssertEqual(wire, #"[["07:40",50,70,100,20,0.3],["Sat \"only\"",0,0,10,5,1]]"#)
    XCTAssertTrue(TextLines.rows([], picture: (1, 1), region: .zero).isEmpty)
  }

  // MARK: reading order

  func testLinesComeTopToBottomThenLeftToRight() {
    func cell(_ text: String, _ x: CGFloat, _ y: CGFloat, height: CGFloat = 14) -> Line { Line(text, CGRect(x: x, y: y, width: 40, height: height)) }
    let read = TextLines.order([cell("09:10", 300, 62), cell("Harbor", 20, 20), cell("Island", 20, 60), cell("07:40", 300, 21)]).map(\.text)
    XCTAssertEqual(read, ["Harbor", "07:40", "Island", "09:10"])
    // Descenders and capitals move a box a point or two: still one row.
    XCTAssertEqual(TextLines.order([cell("quay", 200, 23), cell("Pier", 20, 20), cell("Jetty", 400, 19)]).map(\.text), ["Pier", "quay", "Jetty"])
    // A heading beside small print is on its row; the small print below it is not.
    let mixed = TextLines.order([cell("fares below", 300, 46), cell("to the island", 300, 27), cell("Timetable", 20, 12, height: 30)]).map(\.text)
    XCTAssertEqual(mixed, ["Timetable", "to the island", "fares below"])
    XCTAssertTrue(TextLines.order([]).isEmpty)
  }

  func testAStaircaseOfLinesIsNotOneRow() {
    // Each line is four points lower than the one before, which is within half a line of its neighbour. A rule that
    // compared neighbours would call all six one row and read them right to left.
    var stairs: [Line] = []
    for i in 0..<6 {
      let x = CGFloat(500 - i * 90), y = CGFloat(20 + i * 4)
      stairs.append(Line("step \(i)", CGRect(x: x, y: y, width: 60, height: 14)))
    }
    let read = TextLines.order(stairs.shuffled()).map(\.text)
    XCTAssertEqual(read, ["step 1", "step 0", "step 3", "step 2", "step 5", "step 4"], "a row is as deep as half a line from the line that opened it")
    XCTAssertEqual(TextLines.order(stairs.reversed()).map(\.text), read, "and the answer does not depend on the order they were found in")
  }

  // MARK: two cells read as one

  /// A white picture 200 x 60 holding one line of text in rows 20 to 40: a fare at the right of its cell, then a
  /// code at the left of the next.
  func sheet(_ draw: (inout [UInt8]) -> Void = { _ in }) -> TextLines.Picture {
    var gray = [UInt8](repeating: 255, count: 200 * 60)
    draw(&gray)
    ink(&gray, x: 20..<70, y: 24..<36)
    ink(&gray, x: 90..<150, y: 24..<36)
    return TextLines.Picture(width: 200, height: 60, gray: gray)!
  }
  func paint(_ gray: inout [UInt8], x: Range<Int>, y: Range<Int>, _ value: UInt8, width: Int = 200) {
    for row in y { for column in x { gray[row * width + column] = value } }
  }
  /// A word as letters are: strokes that start and stop at different heights, so no column of it is one brightness.
  func ink(_ gray: inout [UInt8], x: Range<Int>, y: Range<Int>, _ value: UInt8 = 30, width: Int = 200) {
    for column in x {
      let rows = column % 2 == 0 ? y.lowerBound..<(y.upperBound - 3) : (y.lowerBound + 3)..<y.upperBound
      paint(&gray, x: column..<(column + 1), y: rows, value, width: width)
    }
  }
  /// The line as the recognizer returns it: its words meet in the middle of the gap, wherever the ink ends.
  let fareAndCode = Line("12.50 QF-204", CGRect(x: 20, y: 20, width: 130, height: 20), confidence: 0.5,
                         words: [Word("12.50", CGRect(x: 20, y: 20, width: 59, height: 20)), Word("QF-204", CGRect(x: 81, y: 20, width: 69, height: 20))])

  func testALineIsCutWhereAGridLineRunsBetweenTwoWords() {
    let ruled = sheet { self.paint(&$0, x: 80..<82, y: 0..<60, 228) }
    let cells = TextLines.cells(fareAndCode, in: ruled)
    XCTAssertEqual(cells.map(\.text), ["12.50", "QF-204"])
    // Each piece ends where the blank gap begins, so its middle is in its own cell.
    XCTAssertEqual(cells.map(\.box), [CGRect(x: 20, y: 20, width: 50, height: 20), CGRect(x: 90, y: 20, width: 60, height: 20)])
    XCTAssertEqual(cells.map(\.confidence), [0.5, 0.5])
    XCTAssertEqual(cells.map { $0.words.map(\.text) }, [["12.50"], ["QF-204"]])
  }

  func testWithoutAGridLineTwoWordsStayOneLine() {
    XCTAssertEqual(TextLines.cells(fareAndCode, in: sheet()), [fareAndCode])
    // A text cursor between them is as tall as the line and no taller.
    XCTAssertEqual(TextLines.cells(fareAndCode, in: sheet { self.paint(&$0, x: 80..<82, y: 18..<42, 20) }), [fareAndCode])
    // A grid line too pale to tell from the page.
    XCTAssertEqual(TextLines.cells(fareAndCode, in: sheet { self.paint(&$0, x: 80..<82, y: 0..<60, 249) }), [fareAndCode])
    // A line with one word, or whose words are not known, is never looked at.
    let one = Line("12.50", CGRect(x: 20, y: 20, width: 50, height: 20))
    XCTAssertEqual(TextLines.cells(one, in: sheet { self.paint(&$0, x: 80..<82, y: 0..<60, 228) }), [one])
  }

  func testAGridLineIsFoundThroughRowLinesStripesAndAFillThatChanges() {
    // Row lines cross the gap above and below the text, in the grid's own colour.
    let grid = sheet { g in self.paint(&g, x: 0..<200, y: 0..<2, 228); self.paint(&g, x: 0..<200, y: 58..<60, 228); self.paint(&g, x: 80..<82, y: 0..<60, 228) }
    XCTAssertEqual(TextLines.cells(fareAndCode, in: grid).map(\.text), ["12.50", "QF-204"])
    // The row above is shaded: the rule still stands out from it.
    let striped = sheet { g in self.paint(&g, x: 0..<200, y: 0..<20, 244); self.paint(&g, x: 80..<82, y: 0..<60, 228) }
    XCTAssertEqual(TextLines.cells(fareAndCode, in: striped).map(\.text), ["12.50", "QF-204"])
    // No line at all, but the second column is filled: where the fill starts is where the cell does.
    let filled = sheet { self.paint(&$0, x: 80..<200, y: 0..<60, 230) }
    XCTAssertEqual(TextLines.cells(fareAndCode, in: filled).map(\.text), ["12.50", "QF-204"])
    // A dark sheet with paler rules.
    var dark = [UInt8](repeating: 30, count: 200 * 60)
    paint(&dark, x: 80..<82, y: 0..<60, 60); ink(&dark, x: 20..<70, y: 24..<36, 230); ink(&dark, x: 90..<150, y: 24..<36, 230)
    XCTAssertEqual(TextLines.cells(fareAndCode, in: TextLines.Picture(width: 200, height: 60, gray: dark)!).map(\.text), ["12.50", "QF-204"])
  }

  func testTheStemOfALetterIsNotAGridLine() {
    // The fare ends in a letter that is one solid stroke down the whole line, and the code starts with one. Both
    // are as even as a rule from top to bottom of the line, and neither goes on above or below it.
    let stems: (inout [UInt8]) -> Void = { g in self.paint(&g, x: 67..<70, y: 21..<39, 30); self.paint(&g, x: 90..<93, y: 21..<39, 30) }
    XCTAssertEqual(TextLines.cells(fareAndCode, in: sheet(stems)), [fareAndCode])
    // With the rule between them the cut is at the gap, not at a stem.
    let cells = TextLines.cells(fareAndCode, in: sheet { g in stems(&g); self.paint(&g, x: 80..<82, y: 0..<60, 228) })
    XCTAssertEqual(cells.map(\.box), [CGRect(x: 20, y: 20, width: 50, height: 20), CGRect(x: 90, y: 20, width: 60, height: 20)])
  }

  func testOnlyTheRuledGapIsCutAndWordsOfOneCellStayTogether() {
    // "Outer quay" in one cell, then a rule, then a time.
    var gray = [UInt8](repeating: 255, count: 200 * 60)
    for x in [10..<40, 46..<76, 110..<150] { ink(&gray, x: x, y: 24..<36) }
    paint(&gray, x: 92..<94, y: 0..<60, 228)
    let line = Line("Outer quay 07:40", CGRect(x: 10, y: 20, width: 140, height: 20), words: [
      Word("Outer", CGRect(x: 10, y: 20, width: 32, height: 20)), Word("quay", CGRect(x: 44, y: 20, width: 50, height: 20)), Word("07:40", CGRect(x: 96, y: 20, width: 54, height: 20)),
    ])
    let cells = TextLines.cells(line, in: TextLines.Picture(width: 200, height: 60, gray: gray)!)
    XCTAssertEqual(cells.map(\.text), ["Outer quay", "07:40"])
    XCTAssertEqual(cells.map(\.box), [CGRect(x: 10, y: 20, width: 66, height: 20), CGRect(x: 110, y: 20, width: 40, height: 20)])
  }

  func testAPictureOfTheLineAloneIsNotCut() {
    // Cropped to the text itself there is nothing above or below to tell a rule from a cursor by.
    var gray = [UInt8](repeating: 255, count: 200 * 22)
    ink(&gray, x: 20..<70, y: 5..<17); ink(&gray, x: 90..<150, y: 5..<17); paint(&gray, x: 80..<82, y: 0..<22, 228)
    var line = fareAndCode
    line.box = CGRect(x: 20, y: 1, width: 130, height: 20)
    XCTAssertEqual(TextLines.cells(line, in: TextLines.Picture(width: 200, height: 22, gray: gray)!), [line])
    XCTAssertNil(TextLines.Picture(width: 200, height: 22, gray: [0, 1, 2]), "a buffer of the wrong size is no picture")
  }

  // MARK: a rule inside one word

  /// The fare and the code read without a space between them: one word, so there is no gap between words to cut at.
  let fareCode = Line("12.50QF-204", CGRect(x: 20, y: 20, width: 130, height: 20), confidence: 0.5)
  var ruledSheet: TextLines.Picture { sheet { self.paint(&$0, x: 80..<82, y: 0..<60, 228) } }

  func testTwoCellsReadAsOneWordAreToldApartByTheRuleBetweenThem() {
    // The columns on each side of the blank gap the rule runs through, for the reader to read again.
    XCTAssertEqual(TextLines.rule(in: fareCode, picture: ruledSheet), .joined(left: 20..<70, right: 90..<151))
    // Inside one word of a longer line the sides are still the whole line's.
    let longer = Line("Fare 12.50QF-204", CGRect(x: 2, y: 20, width: 148, height: 20),
                      words: [Word("Fare", CGRect(x: 2, y: 20, width: 15, height: 20)), Word("12.50QF-204", CGRect(x: 17, y: 20, width: 133, height: 20))])
    let withFare = sheet { g in self.ink(&g, x: 4..<14, y: 24..<36); self.paint(&g, x: 80..<82, y: 0..<60, 228) }
    XCTAssertEqual(TextLines.rule(in: longer, picture: withFare), .joined(left: 2..<70, right: 90..<151))
  }

  func testAWordIsLeftAloneWithoutARuleThroughItsInk() {
    // No rule, a text cursor in the gap, and a picture with nothing above or below the line.
    XCTAssertNil(TextLines.rule(in: fareCode, picture: sheet()))
    XCTAssertNil(TextLines.rule(in: fareCode, picture: sheet { self.paint(&$0, x: 80..<82, y: 18..<42, 20) }))
    var alone = [UInt8](repeating: 255, count: 200 * 22)
    ink(&alone, x: 20..<70, y: 5..<17); ink(&alone, x: 90..<150, y: 5..<17); paint(&alone, x: 80..<82, y: 0..<22, 228)
    XCTAssertNil(TextLines.rule(in: Line("12.50QF-204", CGRect(x: 20, y: 1, width: 130, height: 20)), picture: TextLines.Picture(width: 200, height: 22, gray: alone)!))
    // A box the recognizer drew a little wide takes in the rule beside the fare. There is ink on one side of it
    // only and no bar in the text, so nothing is read again: in a grid this is every other cell.
    XCTAssertNil(TextLines.rule(in: Line("12.50", CGRect(x: 20, y: 20, width: 64, height: 20)), picture: ruledSheet))
    XCTAssertNil(TextLines.rule(in: Line("QF-204", CGRect(x: 76, y: 20, width: 74, height: 20)), picture: ruledSheet))
    // A line cut at the rule keeps words whose boxes reach into the gap. They are judged inside the piece.
    for piece in TextLines.cells(fareAndCode, in: ruledSheet) { XCTAssertNil(TextLines.rule(in: piece, picture: ruledSheet)) }
  }

  func testTheEdgeOfTheTextNextDoorIsNotACellOfThisLine() {
    // The recognizer drew the code's box wide enough to take in the rule and the last two pixels of the fare. That
    // ink goes on past the box: it is the end of the fare, which is read as a line of its own, and two pixels are
    // nothing to read again.
    XCTAssertNil(TextLines.rule(in: Line("QF-204", CGRect(x: 68, y: 20, width: 82, height: 20)), picture: ruledSheet))
    // The same from the other side: the fare's box runs on into the first pixels of the code.
    XCTAssertNil(TextLines.rule(in: Line("12.50", CGRect(x: 20, y: 20, width: 72, height: 20)), picture: ruledSheet))
    // A cell that holds one thin figure is still a cell: its ink ends inside the box.
    var gray = [UInt8](repeating: 255, count: 200 * 60)
    paint(&gray, x: 80..<82, y: 0..<60, 228); ink(&gray, x: 66..<70, y: 24..<36); ink(&gray, x: 90..<150, y: 24..<36)
    let one = Line("1QF-204", CGRect(x: 64, y: 20, width: 86, height: 20))
    XCTAssertEqual(TextLines.rule(in: one, picture: TextLines.Picture(width: 200, height: 60, gray: gray)!), .joined(left: 64..<70, right: 90..<151))
  }

  func testARuleReadAsABarIsTakenOffTheText() {
    // The box starts at the rule and the text with a bar: the recognizer read the grid line as a character.
    let start = Line("|QF-204", CGRect(x: 78, y: 20, width: 72, height: 20), confidence: 0.5)
    XCTAssertEqual(TextLines.rule(in: start, picture: ruledSheet), .bar(Line("QF-204", CGRect(x: 90, y: 20, width: 60, height: 20), confidence: 0.5)))
    let end = Line("12.50 |", CGRect(x: 20, y: 20, width: 63, height: 20))
    XCTAssertEqual(TextLines.rule(in: end, picture: ruledSheet), .bar(Line("12.50", CGRect(x: 20, y: 20, width: 50, height: 20))))
    // The rule alone, read as a line of its own, leaves no text at all.
    guard case .bar(let nothing)? = TextLines.rule(in: Line("|", CGRect(x: 76, y: 20, width: 10, height: 20)), picture: ruledSheet) else { return XCTFail("a lone bar on a rule is the rule") }
    XCTAssertEqual(nothing.text, "")
    // A bar that is drawn, as tall as the line and no taller, is text and stays.
    let drawn = sheet { self.paint(&$0, x: 80..<82, y: 22..<38, 30) }
    XCTAssertNil(TextLines.rule(in: start, picture: drawn))
  }

  // MARK: look-alike letters

  func testCyrillicLookAlikesInACodeAreWrittenAsTheLatinTheyWereDrawnAs() {
    // С and В here are Cyrillic: the recognizer picks them for the same shapes.
    XCTAssertEqual(TextLines.latinized("\u{0421}\u{0412}-5503"), "CB-5503")
    XCTAssertEqual(TextLines.latinized("171.10 \u{0421}B-5503"), "171.10 CB-5503")
    XCTAssertEqual(TextLines.latinized("\u{0420}K-3390 \u{0430}4"), "PK-3390 a4")
    XCTAssertEqual(TextLines.latinized("Quay 4, 07:40"), "Quay 4, 07:40")
  }

  func testWordsOfACyrillicPageAreLeftAsRead() {
    // A word with a letter that has no Latin twin is Cyrillic, digits or not.
    let ticket = "\u{0411}\u{0438}\u{043B}\u{0435}\u{0442}2"
    XCTAssertEqual(TextLines.latinized(ticket), ticket)
    // A word made only of look-alikes could be either, so it is not touched.
    let owl = "\u{0421}\u{041E}\u{0412}\u{0410}"
    XCTAssertEqual(TextLines.latinized(owl), owl)
    XCTAssertEqual(TextLines.latinized("\(owl) \u{0421}\u{0412}-5503"), "\(owl) CB-5503", "word by word")
  }
}
