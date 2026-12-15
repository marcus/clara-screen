import Foundation

/// The arithmetic of a text field's selected range, apart from the accessibility calls that read and write it (the
/// platform's selectWholeText, caretToEnd, caretAtEnd, selectionCovers and replaceTextViaSelection).
///
/// A range counts a field's text as accessibility does, in UTF-16 code units: a letter is one, an emoji outside the
/// basic plane is two, a letter followed by a combining mark is two, a flag is four, and a line end written as a
/// carriage return and a line feed is two. A count of characters as a person reads them comes out shorter for such
/// a text. A range written by that count would select too little of it, and the keys that follow would leave its
/// tail in the field.
public enum FieldRange {
  /// A range of a field's text: where it starts and how many units it holds.
  public struct Span: Equatable {
    public var location: Int
    public var length: Int
    public init(location: Int, length: Int) { self.location = location; self.length = length }
  }

  /// How long a text is for a range.
  public static func units(_ text: String) -> Int { text.utf16.count }

  /// The range that holds the whole of a text, from its first unit to its last: an empty one for an empty text,
  /// which has nothing to select.
  public static func whole(of text: String) -> Span { Span(location: 0, length: units(text)) }

  /// The empty range after the last character of a text: where a caret at its end is.
  public static func end(of text: String) -> Span { Span(location: units(text), length: 0) }

  /// Whether a selection a field reports is the whole of its text: it starts at 0 and is as long as the text, which
  /// is not empty. `characters` is the field's own count of its text, where it gives one, and it is taken before
  /// the length of `text`, the value as it reads: a field that holds more than its value shows is held to its own
  /// count. `text` is asked for only where the field gives no count. A selection that reaches past the end of the
  /// text is the whole of it too.
  public static func covers(_ selected: Span, characters: Int?, text: @autoclosure () -> String?) -> Bool {
    let count = characters ?? units(text() ?? "")
    return count > 0 && selected.location == 0 && selected.length >= count
  }

  /// Whether a selection a field reports is a caret after the last character of `text`, and nothing else.
  public static func isEnd(_ selected: Span, of text: String) -> Bool { selected == end(of: text) }

  /// A range that was written is looked for in what the field reports afterwards, since an app can report it a
  /// moment after it took the write: this many looks, a selection's and a caret's alike.
  public static let looks = 6
  /// Seconds between two of those looks.
  public static let looksApart = 0.05
}
