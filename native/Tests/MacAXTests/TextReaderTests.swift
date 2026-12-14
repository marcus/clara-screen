import CoreGraphics
import CoreText
import Foundation
import ScreenCore
import XCTest
@testable import clara_screen

/// Recognition on a picture drawn here: no screen, window or permission is involved.
final class TextReaderTests: XCTestCase {
  private static let width = 640, height = 160, rule = 440, fareEnd = 430, boatStart = 452

  /// A ferry timetable at two pixels a point, ruled like a sheet: names from the left, fares ending at a rule and
  /// the boat starting just past it, the way a grid draws a number beside a text cell.
  private func timetable() throws -> CGImage {
    let (width, height) = (Self.width, Self.height)
    let made = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(),
                         bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)
    let ctx = try XCTUnwrap(made)
    ctx.setFillColor(CGColor(gray: 1, alpha: 1))
    ctx.fill(CGRect(x: 0, y: 0, width: width, height: height))
    ctx.setFillColor(CGColor(gray: 0.82, alpha: 1))
    ctx.fill(CGRect(x: Self.rule, y: 0, width: 2, height: height))
    for y in [0, 79, 158] { ctx.fill(CGRect(x: 0, y: y, width: width, height: 2)) }
    let font = CTFontCreateWithName("Helvetica" as CFString, 26, nil)
    let ink = CGColor(gray: 0, alpha: 1)
    func draw(_ text: String, row: Int, left: Int? = nil, right: Int? = nil) {
      let attributes = [NSAttributedString.Key(kCTFontAttributeName as String): font as Any, NSAttributedString.Key(kCTForegroundColorAttributeName as String): ink as Any]
      let line = CTLineCreateWithAttributedString(NSAttributedString(string: text, attributes: attributes))
      let wide = CGFloat(CTLineGetTypographicBounds(line, nil, nil, nil))
      let x = left.map { CGFloat($0) } ?? CGFloat(right ?? 0) - wide
      // The context counts up from the bottom: a baseline 50 pixels into each 80 pixel row.
      ctx.textPosition = CGPoint(x: x, y: CGFloat(height - 80 * row - 50))
      CTLineDraw(line, ctx)
    }
    draw("Outer quay", row: 0, left: 20)
    draw("42.75", row: 0, right: Self.fareEnd)
    draw("Ferry", row: 0, left: Self.boatStart)
    draw("North pier", row: 1, left: 20)
    draw("38.25", row: 1, right: Self.fareEnd)
    draw("Barge", row: 1, left: Self.boatStart)
    return try XCTUnwrap(ctx.makeImage())
  }

  /// A machine that cannot run the recognizer at all (some virtual ones) says so on a blank picture: nothing of
  /// ours is in play there, so that is a skip. Once it reads, every failure below is ours.
  private func requireRecognizer() throws {
    let made = CGContext(data: nil, width: 64, height: 64, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.none.rawValue)
    let blank = try XCTUnwrap(try XCTUnwrap(made).makeImage())
    do { _ = try TextReader.lines(in: blank) } catch { throw XCTSkip("this machine cannot recognize text: \(error)") }
  }

  func testATimetableIsReadInOrderWithEachCellOnItsOwn() throws {
    try requireRecognizer()
    // The picture shows the part of a window that starts at (100, 50), so every box is that far in.
    let region = CGRect(x: 100, y: 50, width: 320, height: 80)
    let rows = try TextReader.read(try timetable(), region: region)
    XCTAssertEqual(rows.map { $0[0] as? String }, ["Outer quay", "42.75", "Ferry", "North pier", "38.25", "Barge"])
    let boxes = rows.map { row in CGRect(x: row[1] as? Int ?? -1, y: row[2] as? Int ?? -1, width: row[3] as? Int ?? -1, height: row[4] as? Int ?? -1) }
    for (row, box) in zip(rows, boxes) {
      XCTAssertTrue(region.contains(box), "\(row) is inside the region that was read")
      let sure = (row[5] as? NSNumber)?.doubleValue ?? -1
      XCTAssertTrue(sure > 0 && sure <= 1, "\(row) has a confidence from 0 to 1")
    }
    // The rule is 220 points into the picture. However the recognizer grouped a fare and the boat beside it, each
    // comes back on its own with its middle in its own cell, so a click there lands on it. A box the recognizer
    // made is a few points loose; one cut at the rule ends at the ink.
    let ruleAt = region.minX + CGFloat(Self.rule) / 2
    for fare in [boxes[1], boxes[4]] {
      XCTAssertTrue(fare.midX < ruleAt - 8, "a fare's middle is left of the rule")
      XCTAssertLessThanOrEqual(abs(fare.maxX - (region.minX + CGFloat(Self.fareEnd) / 2)), 8, "a fare's box ends about where its digits do")
    }
    for boat in [boxes[2], boxes[5]] {
      XCTAssertTrue(boat.midX > ruleAt + 8, "a boat's middle is right of the rule")
      XCTAssertLessThanOrEqual(abs(boat.minX - (region.minX + CGFloat(Self.boatStart) / 2)), 8, "a boat's box starts about where its letters do")
    }
    // Names start 10 points in, and each row's boxes sit in that row's 40 points.
    for name in [boxes[0], boxes[3]] { XCTAssertLessThanOrEqual(abs(name.minX - (region.minX + 10)), 4) }
    for (i, box) in boxes.enumerated() {
      let top = region.minY + CGFloat(i / 3) * 40
      XCTAssertTrue(box.midY > top && box.midY < top + 40, "\(rows[i]) is in row \(i / 3)")
    }
  }

  func testTwoCellsReadAsOneWordAreReadAgainOneByOne() throws {
    try requireRecognizer()
    let image = try timetable()
    let pixels = try XCTUnwrap(TextReader.picture(image))
    // What the recognizer now and then makes of a fare and the boat beside it: one word across the rule, which
    // leaves no space to cut at. Each side is read again on its own.
    let both = TextLines.Line("42.75Ferry", CGRect(x: 362, y: 28, width: 154, height: 30))
    let sides = TextReader.settled(both, by: TextLines.rule(in: both, picture: pixels), in: image)
    XCTAssertEqual(sides.map(\.text), ["42.75", "Ferry"])
    if sides.count == 2 {
      XCTAssertLessThanOrEqual(sides[0].box.maxX, CGFloat(Self.rule))
      XCTAssertGreaterThanOrEqual(sides[1].box.minX, CGFloat(Self.rule))
      XCTAssertTrue(sides.allSatisfy { $0.box.minY >= 20 && $0.box.maxY <= 66 }, "each side is placed in the picture, not in its cut")
    }
    // A line with no rule through a word is not read again: it comes back as it is.
    let name = TextLines.Line("Outer quay", CGRect(x: 20, y: 28, width: 132, height: 30))
    XCTAssertNil(TextLines.rule(in: name, picture: pixels))
    XCTAssertEqual(TextReader.settled(name, by: nil, in: image), [name])
  }

  func testASideTooThinToReadLeavesTheLineAsItWas() throws {
    try requireRecognizer()
    let image = try timetable()
    // The recognizer refuses a picture two pixels wide. A side like that is not worth the whole read: the line
    // stays as it was read, and so does one whose side holds nothing.
    let boat = TextLines.Line("Ferry", CGRect(x: 428, y: 28, width: 88, height: 30))
    XCTAssertEqual(TextReader.settled(boat, by: .joined(left: 428..<430, right: 452..<517), in: image), [boat])
    XCTAssertEqual(TextReader.settled(boat, by: .joined(left: 380..<381, right: 452..<517), in: image), [boat])
    XCTAssertEqual(TextReader.settled(boat, by: .joined(left: 452..<517, right: 560..<640), in: image), [boat])
  }

  func testASecondReadingThatIsNotTheLineLeavesItAsItWasRead() throws {
    try requireRecognizer()
    let image = try timetable()
    // The left side takes in only the end of the fare. Read again it is some of the fare's digits, and with the
    // boat that is not the line that was read: the first reading stands, whole.
    let both = TextLines.Line("42.75Ferry", CGRect(x: 362, y: 28, width: 154, height: 30))
    XCTAssertEqual(TextReader.settled(both, by: .joined(left: 392..<432, right: 452..<517), in: image), [both])
    // The sides that hold the fare and the boat take its place.
    XCTAssertEqual(TextReader.settled(both, by: .joined(left: 362..<432, right: 452..<517), in: image).map(\.text), ["42.75", "Ferry"])
  }

  /// Lines of code in a typewriter face at two pixels a point, starting 20 pixels in, with a margin guide two pixels
  /// wide behind them where the character at `column` starts.
  private func listing(_ lines: [String], guideAt column: Int) throws -> CGImage {
    let width = 640, height = 40 + 60 * lines.count
    let made = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(),
                         bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)
    let ctx = try XCTUnwrap(made)
    ctx.setFillColor(CGColor(gray: 1, alpha: 1))
    ctx.fill(CGRect(x: 0, y: 0, width: width, height: height))
    let font = CTFontCreateWithName("Menlo" as CFString, 26, nil)
    let attributes = [NSAttributedString.Key(kCTFontAttributeName as String): font as Any, NSAttributedString.Key(kCTForegroundColorAttributeName as String): CGColor(gray: 0, alpha: 1) as Any]
    let ten = CTLineCreateWithAttributedString(NSAttributedString(string: "0000000000", attributes: attributes))
    let advance = CGFloat(CTLineGetTypographicBounds(ten, nil, nil, nil)) / 10
    ctx.setFillColor(CGColor(gray: 0.82, alpha: 1))
    ctx.fill(CGRect(x: (20 + CGFloat(column) * advance).rounded() - 1, y: 0, width: 2, height: CGFloat(height)))
    for (row, text) in lines.enumerated() {
      ctx.textPosition = CGPoint(x: 20, y: CGFloat(height - 60 * row - 60))
      CTLineDraw(CTLineCreateWithAttributedString(NSAttributedString(string: text, attributes: attributes)), ctx)
    }
    return try XCTUnwrap(ctx.makeImage())
  }

  func testCodeOverAMarginGuideComesBackAsTheLinesItIs() throws {
    try requireRecognizer()
    // The guide is where the ninth character starts: in the first line that is the space after a word, in the
    // second it is inside one. A rule with text across it is behind the text, so neither line is cut at it.
    let code = ["harbour office summer", "timetables at noon"]
    let image = try listing(code, guideAt: 8)
    let rows = try TextReader.read(image, region: CGRect(x: 0, y: 0, width: 320, height: 80))
    XCTAssertEqual(rows.map { $0[0] as? String }, code)
    // Without the second line the same rule could be the border of a cell, and the first line is two cells.
    let alone = try TextReader.read(try listing([code[0]], guideAt: 8), region: CGRect(x: 0, y: 0, width: 320, height: 50))
    XCTAssertEqual(alone.map { $0[0] as? String }, ["harbour", "office summer"])
  }

  func testAPictureWithoutTextHasNoLines() throws {
    try requireRecognizer()
    let made = CGContext(data: nil, width: 320, height: 200, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)
    let ctx = try XCTUnwrap(made)
    ctx.setFillColor(CGColor(gray: 0.95, alpha: 1))
    ctx.fill(CGRect(x: 0, y: 0, width: 320, height: 200))
    let rows = try TextReader.read(try XCTUnwrap(ctx.makeImage()), region: CGRect(x: 0, y: 0, width: 160, height: 100))
    XCTAssertTrue(rows.isEmpty)
    XCTAssertEqual(String(data: try JSONSerialization.data(withJSONObject: rows), encoding: .utf8), "[]")
  }
}
