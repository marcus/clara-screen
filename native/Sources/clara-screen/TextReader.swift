// Text recognition on a capture held in memory: Vision, on this Mac. Neither the picture nor the text is written
// anywhere, and nothing here logs what was read. What to make of the result is ScreenCore's (TextLines).
import CoreGraphics
import ScreenCore
import Vision

enum TextReader {
  /// The most lines of one picture whose two sides are read again, each a pass of the recognizer. Past it the rest
  /// stay as they were read.
  static let readAgainLimit = 24

  /// The text in a picture that shows `region` of a window (window points from its top left): its lines in reading
  /// order as `[text, x, y, width, height, confidence]`, each box in window points, and a line that spans two cells
  /// of a grid as the two it is.
  static func read(_ image: CGImage, region: CGRect) throws -> [[Any]] {
    var found = try lines(in: image)
    // The picture's pixels are looked at only when there is text to place in them.
    if !found.isEmpty, let pixels = picture(image) {
      var again = 0
      // A rule that runs through a word somewhere is drawn behind the text: no line is cut at it.
      let guides = TextLines.guides(in: found, picture: pixels)
      found = found.flatMap { TextLines.cells($0, in: pixels, guides: guides) }.flatMap { line -> [TextLines.Line] in
        let rule = TextLines.rule(in: line, picture: pixels, guides: guides)
        if case .joined? = rule {
          guard again < readAgainLimit else { return [line] }
          again += 1
        }
        return settled(line, by: rule, in: image)
      }
    }
    return TextLines.rows(TextLines.order(found), picture: (image.width, image.height), region: region)
  }

  /// A line as it stands, or without a rule that was read as a `|`, or as the two cells it joins without a space,
  /// each read again on its own. The two readings take the line's place only when together they hold its
  /// characters, all of them and no other (`TextLines.adds`): a second reading never costs or changes a character
  /// of the first. When a side comes back empty or different, or is too thin for the recognizer to take (it refuses
  /// a picture under three pixels), the line stays as it was read, and one line that cannot be read again is no
  /// reason to fail the read of a whole window.
  static func settled(_ line: TextLines.Line, by rule: TextLines.Rule?, in image: CGImage) -> [TextLines.Line] {
    switch rule {
    case nil: return [line]
    case .bar(let without)?: return without.text.isEmpty ? [] : [without]
    case .joined(let left, let right)?:
      // A quarter of a line above and below: enough for the recognizer, and short of the rows next to this one.
      let pad = max(2, line.box.height / 4)
      var sides: [TextLines.Line] = []
      for side in [left, right] {
        let part = CGRect(x: CGFloat(side.lowerBound), y: line.box.minY - pad, width: CGFloat(side.count), height: line.box.height + 2 * pad)
          .intersection(CGRect(x: 0, y: 0, width: image.width, height: image.height)).integral
        guard !part.isNull, part.width >= 3, part.height >= 3, let cut = image.cropping(to: part),
              let read = try? lines(in: cut), !read.isEmpty else { return [line] }
        sides += read.map { TextLines.Line($0.text, $0.box.offsetBy(dx: part.minX, dy: part.minY), confidence: $0.confidence) }
      }
      return TextLines.adds(sides, upTo: line) ? sides : [line]
    }
  }

  /// The lines Vision finds in a picture, boxes in its pixels from the top left, in no particular order.
  static func lines(in image: CGImage) throws -> [TextLines.Line] {
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    // Figures and codes are read as drawn, never corrected into words.
    request.usesLanguageCorrection = false
    do { try VNImageRequestHandler(cgImage: image, options: [:]).perform([request]) } catch {
      throw ScreenError(.failed, "text recognition failed: \(error.localizedDescription)")
    }
    return (request.results ?? []).compactMap { seen in
      guard let best = seen.topCandidates(1).first else { return nil }
      let box = TextLines.pixels(seen.boundingBox, width: image.width, height: image.height)
      return TextLines.Line(TextLines.latinized(best.string), box, confidence: Double(best.confidence), words: words(of: best, in: image))
    }
  }

  /// Where each word of a line is, when it has more than one and Vision places them all. Else none: a line whose
  /// words are not all known is never cut.
  private static func words(of line: VNRecognizedText, in image: CGImage) -> [TextLines.Word] {
    let text = line.string
    guard text.contains(" ") else { return [] }
    var out: [TextLines.Word] = []
    var at = text.startIndex
    while at < text.endIndex {
      guard text[at] != " " else { at = text.index(after: at); continue }
      let end = text[at...].firstIndex(of: " ") ?? text.endIndex
      guard let seen = try? line.boundingBox(for: at..<end) else { return [] }
      out.append(TextLines.Word(TextLines.latinized(String(text[at..<end])), TextLines.pixels(seen.boundingBox, width: image.width, height: image.height)))
      at = end
    }
    return out
  }

  /// The picture's brightness, a byte a pixel, for finding the grid lines between cells.
  static func picture(_ image: CGImage) -> TextLines.Picture? {
    var gray = [UInt8](repeating: 0, count: image.width * image.height)
    let drawn: Bool = gray.withUnsafeMutableBytes { bytes in
      guard let context = CGContext(data: bytes.baseAddress, width: image.width, height: image.height, bitsPerComponent: 8, bytesPerRow: image.width,
                                    space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.none.rawValue) else { return false }
      context.interpolationQuality = .none
      context.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
      return true
    }
    return drawn ? TextLines.Picture(width: image.width, height: image.height, gray: gray) : nil
  }
}
