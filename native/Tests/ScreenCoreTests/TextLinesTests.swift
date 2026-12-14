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

  func testTheFirstAndTheLastRowOfATableAreCutLikeTheRowsBetween() {
    // The rule of a table starts at its row of headings and ends at its row of totals. Above the first row there
    // is the table's top border, six pixels over the text, and then the page; below the last row the same.
    let headings = sheet { g in self.paint(&g, x: 0..<200, y: 12..<14, 208); self.paint(&g, x: 80..<82, y: 12..<60, 208) }
    XCTAssertEqual(TextLines.cells(fareAndCode, in: headings).map(\.text), ["12.50", "QF-204"])
    let totals = sheet { g in self.paint(&g, x: 0..<200, y: 46..<48, 208); self.paint(&g, x: 80..<82, y: 0..<48, 208) }
    XCTAssertEqual(TextLines.cells(fareAndCode, in: totals).map(\.text), ["12.50", "QF-204"])
    XCTAssertEqual(TextLines.rule(in: fareCode, picture: totals), .joined(left: 20..<70, right: 90..<151), "and one word across the rule is two cells there as well")
    // A box drawn a little tall reaches past the table's last border, which lies right under the letters: the rule
    // then stops inside the box, a tenth of it short of the bottom.
    let tight = sheet { g in self.paint(&g, x: 0..<200, y: 36..<38, 208); self.paint(&g, x: 80..<82, y: 0..<38, 208) }
    XCTAssertEqual(TextLines.cells(fareAndCode, in: tight).map(\.text), ["12.50", "QF-204"])
    let under = sheet { g in self.paint(&g, x: 0..<200, y: 22..<24, 208); self.paint(&g, x: 80..<82, y: 22..<60, 208) }
    XCTAssertEqual(TextLines.cells(fareAndCode, in: under).map(\.text), ["12.50", "QF-204"], "and the same at the top of a first row")
    // A cursor is a little taller than the line it stands in, on both sides: still no rule.
    XCTAssertEqual(TextLines.cells(fareAndCode, in: sheet { self.paint(&$0, x: 80..<82, y: 14..<46, 20) }), [fareAndCode])
    // Nor is a row boxed on its own: its rule ends a few pixels above and below the text, as a cursor does.
    let boxed = sheet { g in self.paint(&g, x: 0..<200, y: 12..<14, 208); self.paint(&g, x: 0..<200, y: 46..<48, 208); self.paint(&g, x: 80..<82, y: 12..<48, 208) }
    XCTAssertEqual(TextLines.cells(fareAndCode, in: boxed), [fareAndCode])
    // Bars drawn as text, one in each line with a gap between them, are not a rule that goes on below the first line.
    let bars = sheet { g in self.paint(&g, x: 80..<82, y: 18..<42, 30); self.paint(&g, x: 80..<82, y: 46..<60, 30) }
    XCTAssertEqual(TextLines.cells(fareAndCode, in: bars), [fareAndCode])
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

  // MARK: a rule that is not the border of a cell

  /// Two lines of code, one above the other, in a picture 200 x 120: the first in rows 20 to 40, with the gap between
  /// its two words at columns 70 to 90; the second in rows 70 to 90, one long word whose letters part at `sliver`.
  func listing(sliver: Range<Int>, _ behind: (inout [UInt8]) -> Void) -> (picture: TextLines.Picture, first: Line, second: Line) {
    var gray = [UInt8](repeating: 255, count: 200 * 120)
    behind(&gray)
    ink(&gray, x: 20..<70, y: 24..<36); ink(&gray, x: 90..<150, y: 24..<36)
    ink(&gray, x: 20..<sliver.lowerBound, y: 74..<86); ink(&gray, x: sliver.upperBound..<150, y: 74..<86)
    let first = Line("where sailing.departs(noon)", CGRect(x: 20, y: 20, width: 130, height: 20),
                     words: [Word("where", CGRect(x: 20, y: 20, width: 59, height: 20)), Word("sailing.departs(noon)", CGRect(x: 81, y: 20, width: 69, height: 20))])
    return (TextLines.Picture(width: 200, height: 120, gray: gray)!, first, Line("announce(sailing.passengers)", CGRect(x: 20, y: 70, width: 130, height: 20)))
  }

  func testACutFallsInTheBlankBetweenTwoWordsNeverInsideOne() {
    // A margin guide two pixels wide runs down the picture behind the code's second word, where two of its
    // letters part. The blank between the two words holds no rule, so the line is whole. Searching from the middle
    // of one word to the middle of the next took that rule for the gap between them.
    var gray = [UInt8](repeating: 255, count: 200 * 60)
    paint(&gray, x: 111..<113, y: 0..<60, 208)
    ink(&gray, x: 20..<70, y: 24..<36); ink(&gray, x: 90..<110, y: 24..<36); ink(&gray, x: 114..<150, y: 24..<36)
    let guide = TextLines.Picture(width: 200, height: 60, gray: gray)!
    XCTAssertEqual(TextLines.cells(fareAndCode, in: guide), [fareAndCode])
    XCTAssertNil(TextLines.rule(in: fareAndCode, picture: guide), "and four pixels between two letters are not the space between two cells")
    // The same guide in the blank between the two words cuts there, as the border of a cell does.
    XCTAssertEqual(TextLines.cells(fareAndCode, in: sheet { self.paint(&$0, x: 84..<86, y: 0..<60, 208) }).map(\.text), ["12.50", "QF-204"])
  }

  func testNoLineIsCutAtARuleThatRunsThroughAWordInAnotherLine() {
    // The guide passes between the two words of the first line and through the one word of the second.
    let code = listing(sliver: 79..<83) { self.paint(&$0, x: 80..<82, y: 0..<120, 208) }
    XCTAssertEqual(TextLines.cells(code.first, in: code.picture).map(\.text), ["where", "sailing.departs(noon)"], "alone, the first line looks like two cells")
    let guides = TextLines.guides(in: [code.first, code.second], picture: code.picture)
    XCTAssertEqual(guides, [80..<82])
    XCTAssertEqual(TextLines.cells(code.first, in: code.picture, guides: guides), [code.first], "a rule with text across it is drawn behind the text")
    // In a table the same rule has no letter near it in any row: nothing is a guide, and every row is cut.
    let table = listing(sliver: 70..<90) { self.paint(&$0, x: 80..<82, y: 0..<120, 208) }
    XCTAssertEqual(TextLines.guides(in: [table.first, table.second], picture: table.picture), [])
    XCTAssertEqual(TextLines.rule(in: table.second, picture: table.picture), .joined(left: 20..<70, right: 90..<151))
  }

  func testAShadedColumnBehindTextIsNoCellEither() {
    // A column of the editor is shaded from 80 to 96. In the first line the shade starts in the blank between the
    // two words. In the second it starts and ends where letters of one word part, four and three pixels wide.
    var gray = [UInt8](repeating: 255, count: 200 * 120)
    paint(&gray, x: 80..<96, y: 0..<120, 228)
    ink(&gray, x: 20..<70, y: 24..<36); ink(&gray, x: 90..<150, y: 24..<36)
    for letters in [20..<79, 83..<95, 98..<150] { ink(&gray, x: letters, y: 74..<86) }
    let picture = TextLines.Picture(width: 200, height: 120, gray: gray)!
    let code = listing(sliver: 79..<83) { _ in }
    XCTAssertEqual(TextLines.cells(code.first, in: picture).count, 2, "where a fill starts is where a cell does, when nothing says otherwise")
    let guides = TextLines.guides(in: [code.first, code.second], picture: picture)
    XCTAssertFalse(guides.isEmpty)
    XCTAssertEqual(TextLines.cells(code.first, in: picture, guides: guides), [code.first])
    XCTAssertNil(TextLines.rule(in: code.second, picture: picture, guides: guides), "and the word the shade lies behind is not read again in halves")
  }

  func testCuttingALineNeverLosesOrChangesACharacter() {
    // Lines of two to six words over rules, fills and cursors put anywhere: between words, inside them, at their
    // edges, running the whole height or stopping at the line. Whatever is cut, the pieces in order are the line.
    var seed: UInt64 = 20_311_204
    func next(_ below: Int) -> Int { seed = seed &* 6_364_136_223_846_793_005 &+ 1_442_695_040_888_963_407; return Int((seed >> 33) % UInt64(below)) }
    let pool = ["Outer", "quay", "42.75", "Ferry", "07:40", "QF-204", "pier", "12", "North", "1,170.00"]
    let width = 420, height = 100
    var cut = 0, whole = 0, again = 0
    for round in 0..<400 {
      // The words: letters a sliver apart, words a space or the paddings of two cells apart. Now and then one word
      // of the recognizer is the texts of two cells, a wide blank apart.
      var letters: [[Range<Int>]] = [], x = 12 + next(20)
      for _ in 0..<(2 + next(5)) {
        var word: [Range<Int>] = []
        for _ in 0..<(1 + next(4)) {
          let letter = 6 + next(12)
          word.append(x..<(x + letter))
          x += letter + (next(6) == 0 ? 8 + next(14) : 1 + next(4))
        }
        letters.append(word)
        x = word[word.count - 1].upperBound + 6 + next(26)
      }
      let blanks = zip(letters, letters.dropFirst()).map { ($0[$0.count - 1].upperBound + $1[0].lowerBound) / 2 }
      let slivers = letters.flatMap { word in zip(word, word.dropFirst()).map { ($0.upperBound + $1.lowerBound) / 2 } }
      // What is drawn behind the text: up to three rules, fills or cursors, in a blank, between two letters or anywhere.
      var gray = [UInt8](repeating: 255, count: width * height)
      for _ in 0..<next(4) {
        let places = [blanks, slivers, [next(width - 4)]][next(3)]
        let at = places.isEmpty ? next(width - 4) : places[next(places.count)]
        let rows = [0..<height, 0..<60, 40..<height, 38..<62][next(4)]
        let wide = next(4) == 0 ? 20 + next(60) : 1 + next(3)
        paint(&gray, x: max(0, at - 1)..<min(width, at - 1 + wide), y: rows, UInt8(200 + next(36)), width: width)
      }
      for word in letters { for letter in word { ink(&gray, x: letter, y: 44..<56, width: width) } }
      // Boxes that meet in the middle of the blank between two words, as the recognizer draws them.
      let spans = letters.map { $0[0].lowerBound..<$0[$0.count - 1].upperBound }
      var words: [Word] = []
      for (i, span) in spans.enumerated() {
        let from = i == 0 ? CGFloat(span.lowerBound - 1) : CGFloat(spans[i - 1].upperBound + span.lowerBound) / 2
        let to = i == spans.count - 1 ? CGFloat(span.upperBound + 1) : CGFloat(span.upperBound + spans[i + 1].lowerBound) / 2
        words.append(Word(pool[next(pool.count)], CGRect(x: from, y: 40, width: to - from, height: 20)))
      }
      let line = Line(words.map(\.text).joined(separator: " "), CGRect(x: words[0].box.minX, y: 40, width: words[words.count - 1].box.maxX - words[0].box.minX, height: 20), words: words)
      let picture = TextLines.Picture(width: width, height: height, gray: gray)!
      for guides in [[], TextLines.guides(in: [line], picture: picture)] {
        let pieces = TextLines.cells(line, in: picture, guides: guides)
        XCTAssertEqual(pieces.map(\.text).joined(separator: " "), line.text, "round \(round): the pieces read in order are the line")
        XCTAssertEqual(pieces.flatMap(\.words), line.words, "round \(round): every word is in one piece, as it was read")
        XCTAssertTrue(zip(pieces, pieces.dropFirst()).allSatisfy { $0.box.maxX <= $1.box.minX }, "round \(round): the pieces lie left to right")
        XCTAssertTrue(pieces[0].box.minX >= line.box.minX && pieces[pieces.count - 1].box.maxX <= line.box.maxX, "round \(round): inside the line's box")
        if pieces.count > 1 { cut += 1 } else { whole += 1 }
        for piece in pieces {
          switch TextLines.rule(in: piece, picture: picture, guides: guides) {
          case .bar?: XCTFail("round \(round): no bar was read, so none is taken off")
          case .joined(let left, let right)?:
            again += 1
            XCTAssertTrue(!left.isEmpty && !right.isEmpty && left.upperBound <= right.lowerBound, "round \(round): the two sides lie apart")
            XCTAssertTrue(CGFloat(left.lowerBound) >= piece.box.minX - 1 && CGFloat(right.upperBound) <= piece.box.maxX + 2, "round \(round): and inside the piece")
          case nil: break
          }
        }
      }
    }
    // Not a test of nothing: some lines are cut, most are not, and a few words are read again as two cells.
    XCTAssertGreaterThan(cut, 40)
    XCTAssertGreaterThan(whole, 200)
    XCTAssertGreaterThan(again, 5)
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

  func testTwoCellsInOneWordAreABlankApartThatNoTwoLettersAre() {
    // A chart's grid line runs between two digits of a figure, four pixels apart: one figure, not two cells.
    var gray = [UInt8](repeating: 255, count: 200 * 60)
    paint(&gray, x: 81..<83, y: 0..<60, 200)
    ink(&gray, x: 20..<80, y: 24..<36); ink(&gray, x: 84..<150, y: 24..<36)
    let figure = Line("48,457", CGRect(x: 20, y: 20, width: 130, height: 20))
    XCTAssertNil(TextLines.rule(in: figure, picture: TextLines.Picture(width: 200, height: 60, gray: gray)!))
    // Six pixels in a line twenty high is the least that parts two cells: three tenths of the line's height.
    XCTAssertEqual(TextLines.width(of: figure), 6)
    for (blank, joined) in [(77..<82, false), (77..<83, true)] {
      var cells = [UInt8](repeating: 255, count: 200 * 60)
      paint(&cells, x: 79..<81, y: 0..<60, 200)
      ink(&cells, x: 20..<blank.lowerBound, y: 24..<36); ink(&cells, x: blank.upperBound..<150, y: 24..<36)
      let rule = TextLines.rule(in: figure, picture: TextLines.Picture(width: 200, height: 60, gray: cells)!)
      XCTAssertEqual(rule, joined ? .joined(left: 20..<blank.lowerBound, right: blank.upperBound..<151) : nil, "a blank of \(blank.count) pixels")
    }
  }

  func testASecondReadingStandsOnlyWhenItHoldsTheCharactersOfTheFirst() {
    let both = Line("42.75Ferry", CGRect(x: 20, y: 20, width: 130, height: 20))
    func read(_ texts: String...) -> [Line] { texts.map { Line($0, CGRect(x: 0, y: 0, width: 10, height: 10)) } }
    XCTAssertTrue(TextLines.adds(read("42.75", "Ferry"), upTo: both))
    XCTAssertTrue(TextLines.adds(read("42.75", "Fer", "ry"), upTo: both), "in as many pieces as they came")
    XCTAssertTrue(TextLines.adds(read("Outer quay", "42.75"), upTo: Line("Outer quay42.75", .zero)), "spaces aside")
    // Shorter, longer, or a character read differently: the first reading stands.
    XCTAssertFalse(TextLines.adds(read("42.75", "Ferr"), upTo: both))
    XCTAssertFalse(TextLines.adds(read("42.75", "Ferry."), upTo: both))
    XCTAssertFalse(TextLines.adds(read("S", "ailing.departs(noon)"), upTo: Line("sailing.departs(noon)", .zero)))
    XCTAssertFalse(TextLines.adds(read("Ferry", "42.75"), upTo: both), "in order")
    XCTAssertFalse(TextLines.adds([], upTo: both))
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

  /// The fare, a bar the recognizer read where the rule is, and the code: three words. The bar's box is under a
  /// pixel wide, as the recognizer draws it.
  func barred(_ words: [(String, ClosedRange<CGFloat>)]) -> Line {
    let boxes = words.map { Word($0.0, CGRect(x: $0.1.lowerBound, y: 20, width: $0.1.upperBound - $0.1.lowerBound, height: 20)) }
    let from = boxes[0].box.minX, to = boxes[boxes.count - 1].box.maxX
    return Line(boxes.map(\.text).joined(separator: " "), CGRect(x: from, y: 20, width: to - from, height: 20), confidence: 0.5, words: boxes)
  }

  func testARuleReadAsABarOfItsOwnIsLeftOut() {
    // Between two cells: each comes back on its own, ending and starting where the blank around the rule does.
    let between = barred([("12.50", 20...79), ("|", 80.4...81), ("QF-204", 83...150)])
    let cells = TextLines.cells(between, in: ruledSheet)
    XCTAssertEqual(cells.map(\.text), ["12.50", "QF-204"])
    XCTAssertEqual(cells.map(\.box), [CGRect(x: 20, y: 20, width: 50, height: 20), CGRect(x: 90, y: 20, width: 60, height: 20)])
    XCTAssertEqual(cells.flatMap(\.words).map(\.text), ["12.50", "QF-204"], "and it is no word of either")
    // At the end of a line and at its start: the cell's right border and its left one.
    let after = TextLines.cells(barred([("12.50", 20...78), ("|", 80.4...81)]), in: ruledSheet)
    XCTAssertEqual(after.map(\.text), ["12.50"])
    XCTAssertEqual(after.map(\.box), [CGRect(x: 20, y: 20, width: 50, height: 20)])
    let before = TextLines.cells(barred([("|", 79...83), ("QF-204", 84...150)]), in: ruledSheet)
    XCTAssertEqual(before.map(\.text), ["QF-204"])
    XCTAssertEqual(before.map(\.box), [CGRect(x: 90, y: 20, width: 60, height: 20)])
    // The rule of a table's last row ends there: still the rule.
    let totals = sheet { g in self.paint(&g, x: 0..<200, y: 46..<48, 208); self.paint(&g, x: 80..<82, y: 0..<48, 208) }
    XCTAssertEqual(TextLines.cells(between, in: totals).map(\.text), ["12.50", "QF-204"])
    // Row lines that cross the rule in its own grey do not break it.
    let grid = sheet { g in self.paint(&g, x: 80..<82, y: 0..<60, 208); for y in [8, 44] { self.paint(&g, x: 0..<200, y: y..<(y + 2), 208) } }
    XCTAssertEqual(TextLines.cells(between, in: grid).map(\.text), ["12.50", "QF-204"])
    // A rule that runs behind text is left out as well, and parts no cells.
    let behind = TextLines.cells(between, in: ruledSheet, guides: [80..<82])
    XCTAssertEqual(behind.map(\.text), ["12.50 QF-204"])
    XCTAssertEqual(behind.map(\.box), [between.box])
  }

  func testABarThatWasTypedIsText() {
    let typed = barred([("12.50", 20...76), ("|", 78...84), ("QF-204", 86...150)])
    // As tall as the line and no taller.
    XCTAssertEqual(TextLines.cells(typed, in: sheet { self.paint(&$0, x: 80..<82, y: 21..<39, 30) }), [typed])
    // Pale, and still drawn.
    XCTAssertEqual(TextLines.cells(typed, in: sheet { self.paint(&$0, x: 80..<82, y: 21..<39, 200) }), [typed])
    // One in each line of a terminal, a row of paper between two of them: they cross nine rows in ten, like a
    // rule, and a rule has no row of paper in it. Whatever is cut there, no bar is lost.
    let stacked = sheet { g in for y in [0, 20, 40] { self.paint(&g, x: 80..<82, y: y..<(y + 19), 30) } }
    XCTAssertEqual(TextLines.ruled(from: 45, to: 120, band: TextLines.bands(of: typed, in: stacked)!, in: stacked),
                   [TextLines.Ruled(gap: 70..<90, rule: [80..<82], solid: [])], "a rule to cut at, and not one that is drawn through")
    XCTAssertEqual(TextLines.cells(typed, in: stacked).flatMap(\.words), typed.words)
    for line in [Line("|QF-204", CGRect(x: 78, y: 20, width: 72, height: 20)), Line("12.50 |", CGRect(x: 20, y: 20, width: 63, height: 20)), Line("|", CGRect(x: 76, y: 20, width: 10, height: 20))] {
      XCTAssertNil(TextLines.rule(in: line, picture: stacked), "\(line.text) keeps its bar")
    }
    // The same with the row between two bars half grey, as the edge of a glyph is drawn.
    let faint = sheet { g in for y in [0, 20, 40] { self.paint(&g, x: 80..<82, y: y..<(y + 19), 30); self.paint(&g, x: 80..<82, y: (y + 19)..<(y + 20), 150) } }
    XCTAssertEqual(TextLines.cells(typed, in: faint).flatMap(\.words), typed.words)
    // Bars that join line over line are one line down the picture, and nothing tells that from a rule.
    XCTAssertEqual(TextLines.cells(typed, in: sheet { self.paint(&$0, x: 80..<82, y: 0..<60, 30) }).map(\.text), ["12.50", "QF-204"])
  }

  func testABarWhereNothingIsDrawnIsLeftOut() {
    // The recognizer now and then ends a code with a bar that is not in the picture: its box is a pixel wide and
    // holds blank paper. The line is the code.
    let after = TextLines.cells(barred([("QF-204", 88...151), ("|", 154.4...155)]), in: sheet())
    XCTAssertEqual(after.map(\.text), ["QF-204"])
    XCTAssertEqual(after.flatMap(\.words).map(\.text), ["QF-204"])
    // Between two words there is no cell border to cut at: one line, without the bar.
    XCTAssertEqual(TextLines.cells(barred([("12.50", 20...76), ("|", 79.4...80), ("QF-204", 86...150)]), in: sheet()).map(\.text), ["12.50 QF-204"])
    // Ink in its box is a character, whatever it is.
    let dot = sheet { self.paint(&$0, x: 154..<156, y: 30..<36, 30) }
    let kept = barred([("QF-204", 88...151), ("|", 153...157)])
    XCTAssertEqual(TextLines.cells(kept, in: dot), [kept])
  }

  func testALineWrittenFromTheRightIsLeftWhole() {
    // The words of a line in a script written from the right come in reading order, each left of the one before,
    // and so do those of a line the recognizer read upside down. Nothing is cut and no bar is judged there.
    let words = [Word("QF-204", CGRect(x: 88, y: 20, width: 63, height: 20)), Word("|", CGRect(x: 80.4, y: 20, width: 0.6, height: 20)), Word("12.50", CGRect(x: 20, y: 20, width: 57, height: 20))]
    let line = Line("QF-204 | 12.50", CGRect(x: 20, y: 20, width: 131, height: 20), words: words)
    for picture in [ruledSheet, sheet()] {
      XCTAssertEqual(TextLines.cells(line, in: picture), [line])
      XCTAssertEqual(TextLines.cells(Line("QF-204 12.50", line.box, words: [words[0], words[2]]), in: picture).map(\.text), ["QF-204 12.50"])
    }
    XCTAssertTrue(TextLines.ruled(from: 120, to: 45, band: TextLines.bands(of: line, in: ruledSheet)!, in: ruledSheet).isEmpty)
    XCTAssertTrue(TextLines.guides(in: [line], picture: ruledSheet).isEmpty)
  }

  func testOnlyABarThatWasNotDrawnIsEverLeftOut() {
    // Lines of two to five words, some of them bars: typed as tall as the line, standing on a rule, or in a blank
    // where nothing is drawn. The words that come back, in order, are the line's without the last two kinds.
    var seed: UInt64 = 5_150_907
    func next(_ below: Int) -> Int { seed = seed &* 6_364_136_223_846_793_005 &+ 1_442_695_040_888_963_407; return Int((seed >> 33) % UInt64(below)) }
    let pool = ["Outer", "quay", "42.75", "Ferry", "07:40", "QF-204"]
    let width = 420, height = 100
    var typed = 0, ruled = 0, blank = 0
    for round in 0..<300 {
      var gray = [UInt8](repeating: 255, count: width * height)
      var words: [Word] = [], kept: [Word] = [], x = 12 + next(20)
      let count = 2 + next(4)
      for i in 0..<count {
        // A bar is never the only thing between two bars: a word stands on each side of it or it ends the line.
        if i > 0, words[words.count - 1].text != "|", next(3) == 0 {
          let kind = next(3), at = x + 4 + next(6)
          switch kind {
          case 0: paint(&gray, x: at..<(at + 2), y: 41..<59, 30, width: width); typed += 1
          case 1: paint(&gray, x: at..<(at + 2), y: 0..<height, UInt8(190 + next(40)), width: width); ruled += 1
          default: blank += 1
          }
          let bar = Word("|", CGRect(x: CGFloat(at) + (kind == 0 ? -2 : 0.4), y: 40, width: kind == 0 ? 6 : 0.6, height: 20))
          words.append(bar)
          if kind == 0 { kept.append(bar) }
          x = at + 2 + 6 + next(8)
        } else {
          let wide = 14 + next(40)
          ink(&gray, x: x..<(x + wide), y: 44..<56, width: width)
          let word = Word(pool[next(pool.count)], CGRect(x: x - 1, y: 40, width: wide + 2, height: 20))
          words.append(word); kept.append(word)
          x += wide + 6 + next(20)
        }
      }
      let line = Line(words.map(\.text).joined(separator: " "), CGRect(x: words[0].box.minX, y: 40, width: words[words.count - 1].box.maxX - words[0].box.minX, height: 20), words: words)
      let pieces = TextLines.cells(line, in: TextLines.Picture(width: width, height: height, gray: gray)!)
      XCTAssertEqual(pieces.flatMap(\.words), kept, "round \(round): \(line.text)")
      XCTAssertEqual(pieces.map(\.text).joined(separator: " "), kept.map(\.text).joined(separator: " "), "round \(round): \(line.text)")
    }
    XCTAssertTrue(typed > 20 && ruled > 20 && blank > 20, "all three kinds were drawn: \(typed) typed, \(ruled) on a rule, \(blank) on nothing")
  }

  // MARK: look-alike letters

  func testACyrillicLookAlikeInAnOtherwiseLatinWordIsWrittenAsTheLatinItWasDrawnAs() {
    // Р, С and А here are Cyrillic: the recognizer picks them for the same shapes, one letter of a code at a time.
    XCTAssertEqual(TextLines.latinized("\u{0420}K-3390"), "PK-3390")
    XCTAssertEqual(TextLines.latinized("171.10 \u{0421}B-5503"), "171.10 CB-5503")
    XCTAssertEqual(TextLines.latinized("\u{0410}H-3162 0x6ad\u{0441}"), "AH-3162 0x6adc")
    XCTAssertEqual(TextLines.latinized("Quay 4, 07:40"), "Quay 4, 07:40")
  }

  func testAWordOfLookAlikesAloneIsLeftAsRead() {
    // ТУ-154 and АН-24 are aircraft on a Russian page, СССР a country: every letter has a Latin twin, and a
    // digit beside them makes none of them Latin.
    for word in ["\u{0422}\u{0423}-154", "\u{0410}\u{041D}-24", "\u{0421}\u{0421}\u{0421}\u{0420}", "\u{0421}\u{0412}-5503"] {
      XCTAssertEqual(TextLines.latinized(word), word)
    }
    let flight = "\u{0420}\u{0435}\u{0439}\u{0441} \u{0422}\u{0423}-154 \u{0432} 9:40"
    XCTAssertEqual(TextLines.latinized(flight), flight)
    // A word with a letter that has no Latin twin is Cyrillic, with a Latin letter in it or not.
    let ticket = "\u{0411}\u{0438}\u{043B}\u{0435}\u{0442}2"
    XCTAssertEqual(TextLines.latinized(ticket), ticket)
    XCTAssertEqual(TextLines.latinized("0xe\u{0431}\u{0430}7"), "0xe\u{0431}\u{0430}7")
    // Word by word: the code beside a Russian word is still folded.
    let owl = "\u{0421}\u{041E}\u{0412}\u{0410}"
    XCTAssertEqual(TextLines.latinized("\(owl) \u{0421}B-5503"), "\(owl) CB-5503")
  }

  func testAWordInTwoAlphabetsAtOnceIsNoReading() {
    // What the recognizer makes of Greek and Hebrew: Latin and Cyrillic letters in one word, at full confidence.
    for text in ["Avaxwonon 12:30 ant\u{00F3} Inv \u{0430}\u{043F}\u{043E}\u{00DF}\u{00E1}\u{0434}\u{0440}\u{0430} 3", "\u{041B}\u{041F}\u{0422}\u{0410}N", "L\u{0416}*0 A* 42.75",
                 "\u{043A}a\u{043B}\u{043F}u\u{00E9}\u{0440}\u{0430}"] {
      XCTAssertTrue(TextLines.garbled(text), text)
    }
    // A Russian line, also with a Latin word hyphened to a Russian one, and Latin text are readings.
    let port = "USB-\u{043F}\u{043E}\u{0440}\u{0442}", net = "5G-\u{0441}\u{0435}\u{0442}\u{044C}"
    let flight = "\u{0420}\u{0435}\u{0439}\u{0441} \u{0422}\u{0423}-154 \u{0432} 9:40"
    for text in [port, net, flight, "Outer quay 42.75", "PK-3390", "D\u{00E9}part \u{00E0} 12 h 30", ""] {
      XCTAssertFalse(TextLines.garbled(text), text)
    }
    // A letter drawn the same in both alphabets settles nothing: АВГ with a Latin A and B may be the Russian word.
    XCTAssertFalse(TextLines.garbled("AB\u{0413}-12"))
    XCTAssertFalse(TextLines.garbled("0xe\u{0431}\u{0430}7"))
  }
}
