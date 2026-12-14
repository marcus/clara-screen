// Text recognized in a picture of a window: where each line is, which of them are two cells read as one, and the
// order they are read in. The recognizer itself (Vision) lives in the helper; everything here is arithmetic on what it
// returns and on the picture's pixels, so it is tested without a screen.
import CoreGraphics
import Foundation

public enum TextLines {
  /// A word of a line, where the recognizer placed it. Its box is in the picture's pixels from the top left.
  public struct Word: Equatable {
    public var text: String
    public var box: CGRect
    public init(_ text: String, _ box: CGRect) { self.text = text; self.box = box }
  }

  /// One recognized line. `box` is in the picture's pixels from its top left. `words` may be empty: they are only
  /// needed to tell two cells from two words.
  public struct Line: Equatable {
    public var text: String
    public var box: CGRect
    public var confidence: Double
    public var words: [Word]
    public init(_ text: String, _ box: CGRect, confidence: Double = 1, words: [Word] = []) {
      self.text = text; self.box = box; self.confidence = confidence; self.words = words
    }
  }

  /// A picture as one byte of brightness per pixel, row 0 at the top.
  public struct Picture {
    public let width: Int, height: Int
    public let gray: [UInt8]
    public init?(width: Int, height: Int, gray: [UInt8]) {
      guard width > 0, height > 0, gray.count == width * height else { return nil }
      self.width = width; self.height = height; self.gray = gray
    }
    @inline(__always) func at(_ x: Int, _ y: Int) -> Int { Int(gray[y * width + x]) }
  }

  // MARK: boxes

  /// The recognizer's box, a share of the picture measured from its bottom left, as pixels from its top left.
  public static func pixels(_ share: CGRect, width: Int, height: Int) -> CGRect {
    CGRect(x: share.minX * CGFloat(width), y: (1 - share.maxY) * CGFloat(height),
           width: share.width * CGFloat(width), height: share.height * CGFloat(height))
  }

  /// A box in the picture's pixels as whole window points, when the picture shows `region` of the window (window
  /// points from its top left). Each edge is rounded on its own, and nothing is thinner than a point.
  public static func place(_ box: CGRect, picture: (width: Int, height: Int), region: CGRect) -> (x: Int, y: Int, width: Int, height: Int) {
    let sx = region.width / CGFloat(max(1, picture.width)), sy = region.height / CGFloat(max(1, picture.height))
    let x0 = (region.minX + box.minX * sx).rounded(), x1 = (region.minX + box.maxX * sx).rounded()
    let y0 = (region.minY + box.minY * sy).rounded(), y1 = (region.minY + box.maxY * sy).rounded()
    return (Int(x0), Int(y0), max(1, Int(x1 - x0)), max(1, Int(y1 - y0)))
  }

  /// Each line as `[text, x, y, width, height, confidence]`, the shape the reply carries: a hundred lines cost about
  /// what their text does, where a named field for each number would double it.
  public static func rows(_ lines: [Line], picture: (width: Int, height: Int), region: CGRect) -> [[Any]] {
    lines.map { line in
      let at = place(line.box, picture: picture, region: region)
      // Whole hundredths as a decimal number, so 0.3 is written 0.3 and not the double nearest to it.
      let sure = NSDecimalNumber(mantissa: UInt64(max(0, min(100, (line.confidence * 100).rounded()))), exponent: -2, isNegative: false)
      return [line.text, at.x, at.y, at.width, at.height, sure]
    }
  }

  // MARK: reading order

  /// Top to bottom, and left to right within a row. A row is opened by its topmost line and holds every line whose
  /// middle is within half a line of that one's (half the smaller of the two heights), so a chain of lines each a
  /// little lower than the last cannot pull a whole column into one row.
  public static func order(_ lines: [Line]) -> [Line] {
    let down = lines.sorted { ($0.box.midY, $0.box.minX) < ($1.box.midY, $1.box.minX) }
    var rows: [[Line]] = []
    var middle: CGFloat = 0, height: CGFloat = 0
    for line in down {
      if !rows.isEmpty, line.box.midY - middle <= min(height, line.box.height) / 2 {
        rows[rows.count - 1].append(line)
      } else {
        rows.append([line]); middle = line.box.midY; height = line.box.height
      }
    }
    return rows.flatMap { $0.sorted { $0.box.minX < $1.box.minX } }
  }

  // MARK: two cells read as one line

  /// How far a column's brightness may vary down the line and still count as one brightness.
  static let flatness = 16
  /// How far a rule's brightness must be from the paper beside it. The palest grid lines in use differ by about 25.
  static let contrast = 10
  /// The share of the rows above, in and below the line that a rule must cross. A text cursor crosses a third.
  static let crossed = 0.85

  /// A line as the cells it spans. The recognizer joins a number at the right of one cell to the text at the left of
  /// the next: they are a few points apart, like two words. What tells them apart is the grid line between them, so
  /// the line is cut at a gap between two words that a vertical rule runs through: a column of pixels that stands
  /// out from the paper in the line itself and for a line's height above and below. A cursor, a `|` and a letter's
  /// stem stop at the line's own height, and no rule means no cut. Each piece keeps its words and ends where the
  /// gap begins, so its middle is inside its own cell.
  public static func cells(_ line: Line, in picture: Picture) -> [Line] {
    guard line.words.count > 1, let band = bands(of: line, in: picture) else { return [line] }
    var out: [Line] = []
    var piece = [line.words[0]], left = line.box.minX
    func close(at right: CGFloat) {
      out.append(Line(piece.map(\.text).joined(separator: " "), CGRect(x: left, y: line.box.minY, width: max(1, right - left), height: line.box.height),
                      confidence: line.confidence, words: piece))
    }
    for (a, b) in zip(line.words, line.words.dropFirst()) {
      if let gap = ruledGap(from: a.box.midX, to: b.box.midX, line: band.middle, around: band.around, in: picture) {
        close(at: CGFloat(gap.lowerBound))
        piece = [b]; left = CGFloat(gap.upperBound)
      } else {
        piece.append(b)
      }
    }
    // Uncut, the line stands exactly as it was read.
    guard !out.isEmpty else { return [line] }
    close(at: line.box.maxX)
    return out
  }

  /// What a rule that runs through one word of a line means for it.
  public enum Rule: Equatable {
    /// The recognizer took the rule for a `|` at the start or the end of the text. The line without it.
    case bar(Line)
    /// Two cells were read as one word, with no space to cut at: the picture's columns on each side of the rule.
    /// Which characters belong to which side cannot be told from the text, so each side is read again on its own.
    case joined(left: Range<Int>, right: Range<Int>)
  }

  /// A rule inside one of the line's words, when it matters. A rule that only grazes a box drawn a little wide is
  /// nothing: the text has no `|` there, and there is ink on one side of it only. Nor is a box that also takes in
  /// the last pixels of the text next door: that ink goes on past the box, and what is inside is thinner than a
  /// letter. It is the neighbour's, which is read as a line of its own.
  public static func rule(in line: Line, picture: Picture) -> Rule? {
    guard let band = bands(of: line, in: picture) else { return nil }
    let start = max(0, Int(line.box.minX)), end = min(picture.width, Int(line.box.maxX) + 1)
    let spans = line.words.isEmpty ? [line.box] : line.words.map { $0.box.intersection(line.box) }
    // Ink no further into the box than a third of the line's height is thinner than most letters.
    let reach = max(2, Int(line.box.height) / 3)
    for (i, span) in spans.enumerated() where !span.isNull {
      guard let gap = ruledGap(from: span.minX, to: span.maxX, line: band.middle, around: band.around, in: picture) else { continue }
      var before = inked(from: max(start, Int(span.minX)), to: gap.lowerBound, line: band.middle, in: picture)
      var after = inked(from: gap.upperBound, to: min(end, Int(span.maxX) + 1), line: band.middle, in: picture)
      if before, i == 0, inked(from: start - 2, to: start, line: band.middle, in: picture),
         !inked(from: start + reach, to: gap.lowerBound, line: band.middle, in: picture) { before = false }
      if after, i == spans.count - 1, inked(from: end, to: end + 2, line: band.middle, in: picture),
         !inked(from: gap.upperBound, to: end - reach, line: band.middle, in: picture) { after = false }
      if before, after { return .joined(left: start..<gap.lowerBound, right: gap.upperBound..<end) }
      if i == 0, !before, line.text.hasPrefix("|") {
        let text = String(line.text.dropFirst()).trimmingCharacters(in: .whitespaces)
        let left = after ? CGFloat(gap.upperBound) : line.box.maxX - 1
        return .bar(Line(text, CGRect(x: left, y: line.box.minY, width: max(1, line.box.maxX - left), height: line.box.height), confidence: line.confidence))
      }
      if i == spans.count - 1, !after, line.text.hasSuffix("|") {
        let text = String(line.text.dropLast()).trimmingCharacters(in: .whitespaces)
        return .bar(Line(text, CGRect(x: line.box.minX, y: line.box.minY, width: max(1, CGFloat(gap.lowerBound) - line.box.minX), height: line.box.height),
                         confidence: line.confidence))
      }
    }
    return nil
  }

  /// The rows of the picture a line is judged by: `middle`, where its letters are looked for, and `around`, which a
  /// rule must cross. Nil for a line too thin to judge, or with too little picture above and below it.
  static func bands(of line: Line, in picture: Picture) -> (middle: Range<Int>, around: Range<Int>)? {
    let top = max(0, Int(line.box.minY.rounded(.down))), bottom = min(picture.height, Int(line.box.maxY.rounded(.up)))
    let height = bottom - top
    guard height >= 5 else { return nil }
    let above = max(0, top - height), below = min(picture.height, bottom + height)
    // With less than half a line of picture around it there is nothing to tell a rule from a cursor by.
    guard (below - above) * 2 >= height * 3 else { return nil }
    // Letters are looked for in the middle three fifths of the line: a box drawn a little tall takes in the row
    // line under the text, which would make every column look inked.
    return ((top + height / 5)..<(bottom - height / 5), above..<below)
  }

  /// Whether a column from `from` up to `to` holds ink in the rows of `line`: a brightness that varies down them.
  static func inked(from: Int, to: Int, line: Range<Int>, in p: Picture) -> Bool {
    let first = max(0, from), last = min(p.width, to)
    guard first < last else { return false }
    for x in first..<last {
      var low = 255, high = 0
      for y in line { let v = p.at(x, y); low = min(low, v); high = max(high, v) }
      if high - low > flatness { return true }
    }
    return false
  }

  /// The gap in a stretch of a line, such as from the middle of one word to the middle of the next, that a vertical
  /// rule runs through. `line` is the rows letters are looked for in, `around` the rows a rule must cross.
  static func ruledGap(from: CGFloat, to: CGFloat, line: Range<Int>, around: Range<Int>, in p: Picture) -> Range<Int>? {
    let first = max(0, Int(from)), last = min(p.width, Int(to) + 1)
    guard last - first >= 3, !line.isEmpty else { return nil }
    // Each column down the line: its brightness when it has one, or -1 where the brightness varies, which is ink.
    var level = [Int](repeating: -1, count: last - first)
    for x in first..<last {
      var low = 255, high = 0, sum = 0
      for y in line { let v = p.at(x, y); low = min(low, v); high = max(high, v); sum += v }
      if high - low <= flatness { level[x - first] = sum / line.count }
    }
    // The paper is what most even columns are: the gap and the slivers between letters. The others are a rule, the
    // stem of a letter or a cursor.
    let even = level.filter { $0 >= 0 }.sorted()
    guard even.count >= 3 else { return nil }
    let paper = even[even.count / 2]
    let blank = (first..<last).filter { level[$0 - first] >= 0 && abs(level[$0 - first] - paper) <= contrast }
    let marks = (first..<last).filter { level[$0 - first] >= 0 && abs(level[$0 - first] - paper) > contrast }
    guard !blank.isEmpty, !marks.isEmpty else { return nil }
    // A mark is a rule when it stands out from the paper in nearly every row around the line as well. The paper of
    // a row is the middle brightness of its blank columns, so a shaded row above does not hide the rule in it.
    var hits = [Int](repeating: 0, count: marks.count)
    var row = [Int](repeating: 0, count: blank.count)
    for y in around {
      for (i, x) in blank.enumerated() { row[i] = p.at(x, y) }
      row.sort()
      let here = row[row.count / 2]
      for (i, x) in marks.enumerated() where abs(p.at(x, y) - here) > contrast { hits[i] += 1 }
    }
    let needed = Int((Double(around.count) * crossed).rounded(.up))
    var open = [Bool](repeating: false, count: last - first), ruled = open
    for x in blank { open[x - first] = true }
    for (i, x) in marks.enumerated() where hits[i] >= needed { open[x - first] = true; ruled[x - first] = true }
    // The gap is the widest run of blank and ruled columns that holds a rule. A sliver between two letters holds
    // none, and neither does the margin of a box drawn a little wide.
    var gap = 0..<0, start: Int?
    for x in first...last {
      if x < last, open[x - first] { start = start ?? x } else if let s = start {
        if x - s > gap.count, (s..<x).contains(where: { ruled[$0 - first] }) { gap = s..<x }
        start = nil
      }
    }
    return gap.count >= 3 ? gap : nil
  }

  // MARK: look-alike letters

  /// Cyrillic letters drawn exactly like a Latin one. With language correction off the recognizer picks either.
  static let lookAlikes: [Character: Character] = [
    "А": "A", "В": "B", "Е": "E", "К": "K", "М": "M", "Н": "H", "О": "O", "Р": "P", "С": "C", "Т": "T", "У": "Y", "Х": "X",
    "Ѕ": "S", "І": "I", "Ј": "J", "а": "a", "е": "e", "о": "o", "р": "p", "с": "c", "у": "y", "х": "x", "ѕ": "s", "і": "i", "ј": "j",
  ]

  /// The text with Cyrillic look-alikes written as the Latin letters they were drawn as: `СВ-5503`, read with a
  /// Cyrillic С and В, is `CB-5503`. Only inside a word that also holds a Latin letter or a digit and no other
  /// Cyrillic letter, so a word of a Cyrillic page is left as it was read.
  public static func latinized(_ text: String) -> String {
    guard text.unicodeScalars.contains(where: { (0x0400...0x04FF).contains($0.value) }) else { return text }
    return text.split(separator: " ", omittingEmptySubsequences: false).map { word -> String in
      var latin = false, alike = false
      for c in word {
        if c.isASCII, c.isLetter || c.isNumber { latin = true }
        else if lookAlikes[c] != nil { alike = true }
        else if c.unicodeScalars.contains(where: { (0x0400...0x04FF).contains($0.value) }) { return String(word) }
      }
      return latin && alike ? String(word.map { lookAlikes[$0] ?? $0 }) : String(word)
    }.joined(separator: " ")
  }
}
