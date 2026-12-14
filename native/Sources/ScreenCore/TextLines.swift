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
  /// The share of rows a rule must cross: of those above, in and below the line taken together, or of one side and
  /// of the line as far as its letters go, each on its own, since the rule of a table's first row starts there and
  /// that of its last row ends there. A text cursor crosses the line and little more.
  static let crossed = 0.85
  /// How wide the blank around a rule must be, as a share of the line's height, before one word of the recognizer
  /// is taken for the texts of two cells. Two letters of a word are closer than this, also in a typewriter face.
  static let apart = 0.3

  /// A line as the cells it spans. The recognizer joins a number at the right of one cell to the text at the left of
  /// the next: they are a few points apart, like two words. What tells them apart is the grid line between them, so
  /// the line is cut at the blank between two words that a vertical rule runs through: a column of pixels that
  /// stands out from the paper in the line itself and for a line's height above and below. A cursor, a `|` and a
  /// letter's stem stop at the line's own height, and no rule means no cut.
  ///
  /// A cut never costs a character. It falls in the blank between two words, never inside one; each piece keeps its
  /// words as they were read, and the pieces in order are the line. A rule that runs through a word somewhere is no
  /// place to cut in any line (`guides`): the margin guide of a code editor and the grid line of a chart cross
  /// text, and the border of a cell does not. Each piece ends where the blank begins, so its middle is inside its
  /// own cell.
  ///
  /// The one thing left out is a `|` between two words or at an end of the line that was never drawn as a
  /// character (`bar`): the rule itself, read as one, or a bar the recognizer added where the picture is blank.
  public static func cells(_ line: Line, in picture: Picture, guides: [Range<Int>] = []) -> [Line] {
    guard line.words.count > 1, let band = bands(of: line, in: picture) else { return [line] }
    var out: [Line] = [], piece: [Word] = [], left = line.box.minX, marked = false
    func close(at right: CGFloat) {
      guard !piece.isEmpty else { return }
      out.append(Line(piece.map(\.text).joined(separator: " "), CGRect(x: left, y: line.box.minY, width: max(1, right - left), height: line.box.height),
                      confidence: line.confidence, words: piece))
      piece = []
    }
    for (i, word) in line.words.enumerated() {
      if let bar = bar(i, of: line, band: band, in: picture) {
        // No character of the text. Where it is the rule itself, the cell before it ends where the blank around
        // the rule begins and the next starts where that blank ends. A rule behind text parts no cells.
        marked = true
        if case .rule(let rule) = bar, !crosses(rule, guides) { close(at: CGFloat(rule.gap.lowerBound)); left = CGFloat(rule.gap.upperBound) }
        continue
      }
      if let before = piece.last, let gap = blank(between: before, and: word, band: band, in: picture, guides: guides) {
        close(at: CGFloat(gap.lowerBound)); left = CGFloat(gap.upperBound)
      }
      piece.append(word)
    }
    // Uncut, the line stands exactly as it was read.
    guard marked || !out.isEmpty else { return [line] }
    close(at: line.box.maxX)
    return out
  }

  /// What a lone `|` among the words of a line is, when it is no character that was drawn.
  enum Bar {
    /// A rule the recognizer read as a character: the bar stands on a rule that goes on past the line without a
    /// break (`Ruled.solid`). A bar that was typed stops at the line's own height, and bars typed one under the
    /// other have paper between them: those are text.
    case rule(Ruled)
    /// Nothing at all: the recognizer now and then adds a bar after a code, in a box a pixel wide, where every
    /// column of the line is the same blank paper.
    case nothing
  }

  /// What the word at `i` is when it is a lone `|` that is not text, else nil.
  static func bar(_ i: Int, of line: Line, band: Bands, in picture: Picture) -> Bar? {
    let word = line.words[i]
    guard word.text == "|" else { return nil }
    // The blank the bar stands in, whole: from the middle of the word before to the middle of the word after. At
    // an end of the line, a third of a line past the bar: the recognizer's box for it may be a pixel wide.
    let reach = CGFloat(max(2, Int(line.box.height) / 3))
    let from = i > 0 ? line.words[i - 1].box.midX : word.box.minX - reach
    let to = i + 1 < line.words.count ? line.words[i + 1].box.midX : word.box.maxX + reach
    let left = Int(word.box.minX) - 2, right = Int(word.box.maxX) + 2
    if let rule = ruled(from: from, to: to, band: band, in: picture).first(where: { run in run.solid.contains { $0.lowerBound <= right && $0.upperBound > left } }) {
      return .rule(rule)
    }
    // Nothing drawn: the columns of its box, and one more on each side, are all the paper of the stretch.
    let first = max(0, Int(from)), last = min(picture.width, Int(to) + 1)
    let low = max(first, Int(word.box.minX) - 1), high = min(last, Int(word.box.maxX) + 2)
    guard high - low >= 3, let (level, paper) = columns(first..<last, line: band.middle, in: picture) else { return nil }
    return (low..<high).allSatisfy { level[$0 - first] >= 0 && abs(level[$0 - first] - paper) <= contrast } ? .nothing : nil
  }

  /// The blank between two words next to each other, when a rule runs through it that is the border of a cell.
  /// The recognizer's boxes for two words meet inside the blank between them, so the blank is the run of columns
  /// free of ink that holds that place. A run anywhere else between the middles of the two words is the gap
  /// between two letters, and a rule in it runs through the word.
  static func blank(between a: Word, and b: Word, band: Bands, in picture: Picture, guides: [Range<Int>]) -> Range<Int>? {
    let low = Int(min(a.box.maxX, b.box.minX)) - 1, high = Int(max(a.box.maxX, b.box.minX)) + 1
    for run in ruled(from: a.box.midX, to: b.box.midX, band: band, in: picture) where run.gap.lowerBound <= high && run.gap.upperBound > low {
      return crosses(run, guides) ? nil : run.gap
    }
    return nil
  }

  /// The rules that run through a word in some line, as the columns of the picture they are in. Such a rule is
  /// drawn behind text: a margin guide or a shaded column in an editor, a grid line of a chart. No line is cut at
  /// it. The border of a cell never has a letter close on both sides of it, so where the blank around a rule is as
  /// wide as the space between two cells (`apart`), or the rule is less than a letter into the box (the recognizer
  /// draws a box a little wide, into the cell next door), it is not counted here.
  public static func guides(in lines: [Line], picture: Picture) -> [Range<Int>] {
    var out: [Range<Int>] = []
    for line in lines {
      guard let band = bands(of: line, in: picture) else { continue }
      let wide = width(of: line), reach = max(2, Int(line.box.height) / 3)
      for span in line.words.isEmpty ? [line.box] : line.words.map({ $0.box.intersection(line.box) }) where !span.isNull {
        let start = max(0, Int(span.minX)), end = min(picture.width, Int(span.maxX) + 1)
        for run in ruled(from: span.minX, to: span.maxX, band: band, in: picture, least: 1) where run.gap.count < wide {
          guard run.gap.lowerBound - start >= reach, end - run.gap.upperBound >= reach,
                inked(from: start, to: run.gap.lowerBound, line: band.middle, in: picture),
                inked(from: run.gap.upperBound, to: end, line: band.middle, in: picture) else { continue }
          out += run.rule
        }
      }
    }
    return out
  }

  /// Whether the rule of a run is one of `guides`: its columns are theirs, or lie right beside them, as the two
  /// sides of a change of shade do.
  static func crosses(_ run: Ruled, _ guides: [Range<Int>]) -> Bool {
    run.rule.contains { rule in guides.contains { $0.lowerBound <= rule.upperBound + 1 && rule.lowerBound <= $0.upperBound + 1 } }
  }

  /// The narrowest blank, in pixels, that parts the texts of two cells in a line of this height.
  static func width(of line: Line) -> Int { max(3, Int((line.box.height * apart).rounded(.up))) }

  /// What a rule that runs through one word of a line means for it.
  public enum Rule: Equatable {
    /// The recognizer took the rule for a `|` at the start or the end of the text. The line without it.
    case bar(Line)
    /// Two cells were read as one word, with no space to cut at: the picture's columns on each side of the rule.
    /// Which characters belong to which side cannot be told from the text, so each side is read again on its own,
    /// and the two readings stand only when together they are the word that was read (`adds`).
    case joined(left: Range<Int>, right: Range<Int>)
  }

  /// A rule inside one of the line's words, when it matters. A rule that only grazes a box drawn a little wide is
  /// nothing: the text has no `|` there, and there is ink on one side of it only. Nor is a box that also takes in
  /// the last pixels of the text next door: that ink goes on past the box, and what is inside is thinner than a
  /// letter. It is the neighbour's, which is read as a line of its own. And a rule with a letter close on each
  /// side runs through a word, as a margin guide does: only across a blank as wide as the space between two cells
  /// (`apart`), and never at one of `guides`, is the word taken for two cells.
  public static func rule(in line: Line, picture: Picture, guides: [Range<Int>] = []) -> Rule? {
    guard let band = bands(of: line, in: picture) else { return nil }
    let start = max(0, Int(line.box.minX)), end = min(picture.width, Int(line.box.maxX) + 1)
    let spans = line.words.isEmpty ? [line.box] : line.words.map { $0.box.intersection(line.box) }
    // Ink no further into the box than a third of the line's height is thinner than most letters.
    let reach = max(2, Int(line.box.height) / 3), wide = width(of: line)
    for (i, span) in spans.enumerated() where !span.isNull {
      for run in ruled(from: span.minX, to: span.maxX, band: band, in: picture) {
        let gap = run.gap
        var before = inked(from: max(start, Int(span.minX)), to: gap.lowerBound, line: band.middle, in: picture)
        var after = inked(from: gap.upperBound, to: min(end, Int(span.maxX) + 1), line: band.middle, in: picture)
        if before, i == 0, inked(from: start - 2, to: start, line: band.middle, in: picture),
           !inked(from: start + reach, to: gap.lowerBound, line: band.middle, in: picture) { before = false }
        if after, i == spans.count - 1, inked(from: end, to: end + 2, line: band.middle, in: picture),
           !inked(from: gap.upperBound, to: end - reach, line: band.middle, in: picture) { after = false }
        if before, after {
          guard gap.count >= wide, !crosses(run, guides) else { continue }
          return .joined(left: start..<gap.lowerBound, right: gap.upperBound..<end)
        }
        // A bar is taken off the text only where the rule is drawn through: one that was typed is text.
        guard !run.solid.isEmpty else { continue }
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
    }
    return nil
  }

  /// Whether these pieces, in order, hold the characters of the line: all of them and no other, spaces aside. A
  /// second reading of a part of the picture stands in for the first only when it does. One that is shorter, or
  /// that reads a character differently, loses to what was read first.
  public static func adds(_ pieces: [Line], upTo line: Line) -> Bool {
    func bare(_ text: String) -> String { text.filter { !$0.isWhitespace } }
    return !pieces.isEmpty && bare(pieces.map(\.text).joined()) == bare(line.text)
  }

  /// The rows of the picture a line is judged by: `box`, the rows it covers; `middle`, where its letters are looked
  /// for; and `around`, which a rule must cross.
  struct Bands {
    var box: Range<Int>, middle: Range<Int>, around: Range<Int>
  }

  /// The rows a line is judged by. Nil for a line too thin to judge, or with too little picture above and below it.
  static func bands(of line: Line, in picture: Picture) -> Bands? {
    let top = max(0, Int(line.box.minY.rounded(.down))), bottom = min(picture.height, Int(line.box.maxY.rounded(.up)))
    let height = bottom - top
    guard height >= 5 else { return nil }
    let above = max(0, top - height), below = min(picture.height, bottom + height)
    // With less than half a line of picture around it there is nothing to tell a rule from a cursor by.
    guard (below - above) * 2 >= height * 3 else { return nil }
    // Letters are looked for in the middle three fifths of the line: a box drawn a little tall takes in the row
    // line under the text, which would make every column look inked.
    return Bands(box: top..<bottom, middle: (top + height / 5)..<(bottom - height / 5), around: above..<below)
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

  /// The columns of a stretch of a line, down the rows of its letters: for each its brightness when it has one, or
  /// -1 where the brightness varies, which is ink; and the paper, which is what most even columns are: the gaps
  /// and the slivers between letters. The others are a rule, the stem of a letter or a cursor. Nil for a stretch
  /// under three columns, or with fewer than three even ones.
  static func columns(_ stretch: Range<Int>, line: Range<Int>, in p: Picture) -> (level: [Int], paper: Int)? {
    guard stretch.count >= 3, stretch.lowerBound >= 0, stretch.upperBound <= p.width, !line.isEmpty else { return nil }
    var level = [Int](repeating: -1, count: stretch.count)
    for x in stretch {
      var low = 255, high = 0, sum = 0
      for y in line { let v = p.at(x, y); low = min(low, v); high = max(high, v); sum += v }
      if high - low <= flatness { level[x - stretch.lowerBound] = sum / line.count }
    }
    let even = level.filter { $0 >= 0 }.sorted()
    guard even.count >= 3 else { return nil }
    return (level, even[even.count / 2])
  }

  /// A rule through a stretch of a line: `gap`, the run of columns free of ink that it lies in; `rule`, the
  /// columns of that run that are the rule itself; and `solid`, those of them that go on without a break. A rule
  /// that is drawn does. Bars typed one under the other do not, however tight the lines: there is a row of paper
  /// between two of them.
  struct Ruled: Equatable {
    var gap: Range<Int>
    var rule: [Range<Int>]
    var solid: [Range<Int>] = []
  }

  /// The runs of columns free of ink that a vertical rule runs through, in a stretch of a line such as one word or
  /// from the middle of one word to the middle of the next, left to right. A run narrower than `least` is skipped.
  static func ruled(from: CGFloat, to: CGFloat, band: Bands, in p: Picture, least: Int = 3) -> [Ruled] {
    let first = max(0, Int(from)), last = min(p.width, Int(to) + 1)
    let line = band.middle, around = band.around
    // A stretch that ends before it starts is two words of a line written from the right: nothing is cut there.
    guard first < last, let (level, paper) = columns(first..<last, line: line, in: p) else { return [] }
    let blank = (first..<last).filter { level[$0 - first] >= 0 && abs(level[$0 - first] - paper) <= contrast }
    let marks = (first..<last).filter { level[$0 - first] >= 0 && abs(level[$0 - first] - paper) > contrast }
    guard !blank.isEmpty, !marks.isEmpty else { return [] }
    // A mark is a rule when it stands out from the paper in nearly every row around the line as well. The paper of
    // a row is the middle brightness of its blank columns, so a shaded row above does not hide the rule in it.
    // Counted in all the rows, in those above the line and below it, and in the line from its top down to where
    // its letters end (`head`) and from where they start down to its bottom (`foot`).
    var all = [Int](repeating: 0, count: marks.count), above = all, below = all, head = all, foot = all
    // Row by row as well, the paper and whether each mark is held there: at three quarters of its strength or
    // more, which the faint row at the end of a typed bar is not.
    let span = around.count
    var papers = [Int](repeating: 0, count: span), held = [Bool](repeating: false, count: marks.count * span)
    var row = [Int](repeating: 0, count: blank.count)
    for (k, y) in around.enumerated() {
      for (i, x) in blank.enumerated() { row[i] = p.at(x, y) }
      row.sort()
      let here = row[row.count / 2]
      papers[k] = here
      for (i, x) in marks.enumerated() {
        let stands = abs(p.at(x, y) - here)
        if stands * 4 >= abs(level[x - first] - paper) * 3 { held[i * span + k] = true }
        guard stands > contrast else { continue }
        all[i] += 1
        if y < band.box.lowerBound { above[i] += 1 } else if y >= band.box.upperBound { below[i] += 1 } else {
          if y < line.upperBound { head[i] += 1 }
          if y >= line.lowerBound { foot[i] += 1 }
        }
      }
    }
    // A mark goes on without a break when no row of the paper around it lies between two rows that hold it. Rows
    // of another brightness between them are a line or a band drawn across, which hides it.
    func unbroken(_ i: Int) -> Bool {
      var last: Int?
      for k in 0..<span where held[i * span + k] {
        if let l = last, k - l > 1 {
          for j in (l + 1)..<k where abs(papers[j] - papers[l]) <= contrast || abs(papers[j] - papers[k]) <= contrast { return false }
        }
        last = k
      }
      return true
    }
    func most(_ hits: Int, of rows: Int) -> Bool { hits >= Int((Double(rows) * crossed).rounded(.up)) }
    let tall = band.box.count, up = band.box.lowerBound - around.lowerBound, down = around.upperBound - band.box.upperBound
    var open = [Bool](repeating: false, count: last - first), rule = open, solid = open
    for x in blank { open[x - first] = true }
    for (i, x) in marks.enumerated() {
      // Through the line and on, above it and below it. Or on one side only, where a table starts or ends: then
      // through nearly all of that side, with half a line of picture there at least, and through the line as far
      // as its letters go, each on its own. No further: a box drawn a little tall reaches past the table's last
      // border. Bars stacked line over line have a gap between them and fall short on the side.
      let through = most(all[i], of: around.count)
      let over = up * 2 >= tall && most(above[i], of: up) && most(head[i], of: line.upperBound - band.box.lowerBound)
      let under = down * 2 >= tall && most(below[i], of: down) && most(foot[i], of: band.box.upperBound - line.lowerBound)
      if through || over || under { open[x - first] = true; rule[x - first] = true; solid[x - first] = unbroken(i) }
    }
    // A run of blank and ruled columns that holds a rule. A sliver between two letters holds none, and neither
    // does the margin of a box drawn a little wide.
    var out: [Ruled] = [], start: Int?
    for x in first...last {
      if x < last, open[x - first] { start = start ?? x; continue }
      guard let from = start else { continue }
      start = nil
      var ruled: [Range<Int>] = [], whole: [Range<Int>] = [], began: Int?, sound: Int?
      for column in from...x {
        if column < x, rule[column - first] { began = began ?? column } else if let b = began { ruled.append(b..<column); began = nil }
        if column < x, solid[column - first] { sound = sound ?? column } else if let s = sound { whole.append(s..<column); sound = nil }
      }
      if x - from >= least, !ruled.isEmpty { out.append(Ruled(gap: from..<x, rule: ruled, solid: whole)) }
    }
    return out
  }

  // MARK: look-alike letters

  /// Cyrillic letters drawn exactly like a Latin one. With language correction off the recognizer picks either.
  static let lookAlikes: [Character: Character] = [
    "А": "A", "В": "B", "Е": "E", "К": "K", "М": "M", "Н": "H", "О": "O", "Р": "P", "С": "C", "Т": "T", "У": "Y", "Х": "X",
    "Ѕ": "S", "І": "I", "Ј": "J", "а": "a", "е": "e", "о": "o", "р": "p", "с": "c", "у": "y", "х": "x", "ѕ": "s", "і": "i", "ј": "j",
  ]

  /// The text with Cyrillic look-alikes written as the Latin letters they were drawn as: `РK-3390`, read with a
  /// Cyrillic Р beside the Latin K, is `PK-3390`. Only inside a word that is otherwise Latin: it holds a Latin
  /// letter and no Cyrillic letter without a twin. A word made of look-alikes alone, digits or not, is left as it
  /// was read, since nothing tells the code `CB-5503` from the Russian `ТУ-154`, and neither is a word of a
  /// Cyrillic page.
  public static func latinized(_ text: String) -> String {
    guard text.unicodeScalars.contains(where: { (0x0400...0x04FF).contains($0.value) }) else { return text }
    return text.split(separator: " ", omittingEmptySubsequences: false).map { word -> String in
      var latin = false, alike = false
      for c in word {
        if c.isASCII, c.isLetter { latin = true }
        else if lookAlikes[c] != nil { alike = true }
        else if c.unicodeScalars.contains(where: { (0x0400...0x04FF).contains($0.value) }) { return String(word) }
      }
      return latin && alike ? String(word.map { lookAlikes[$0] ?? $0 }) : String(word)
    }.joined(separator: " ")
  }

  /// The confidence a line is held to when its text cannot be a reading: the recognizer's own lowest mark.
  public static let doubt = 0.3

  /// Whether a word of the text is written in two alphabets at once: letters side by side, one that only Latin
  /// has and one that only Cyrillic has. Nothing is spelled so. It is what the recognizer makes of a script it
  /// does not know, Greek or Hebrew, and it gives such a line full confidence. A letter drawn the same in both
  /// alphabets counts for neither, and a hyphen parts two words, so `USB-порт` is no such word.
  public static func garbled(_ text: String) -> Bool {
    guard text.unicodeScalars.contains(where: { (0x0400...0x04FF).contains($0.value) }) else { return false }
    let twins = Set(lookAlikes.values)
    var latin = false, cyrillic = false
    for c in text {
      guard c.isLetter else { latin = false; cyrillic = false; continue }
      if c.unicodeScalars.contains(where: { (0x0400...0x04FF).contains($0.value) }) {
        if lookAlikes[c] == nil { cyrillic = true }
      } else if c.unicodeScalars.allSatisfy({ $0.value < 0x0250 }), !twins.contains(c) {
        latin = true
      }
      if latin, cyrillic { return true }
    }
    return false
  }
}
