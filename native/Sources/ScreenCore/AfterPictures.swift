// The pictures taken after acts, as files in the helper's own folder: how one is named, and which of them go when
// there are more than the ceiling. A look is named otherwise, so nothing here ever names one. Pure: the rule is
// tested without a folder.
import Foundation

public enum AfterPictures {
  /// How many pictures taken after acts the helper keeps in its own folder. When one more is written, the oldest go.
  public static let ceiling = 500

  /// The file name of a picture taken after an act: `after-`, the time it was taken as thirteen digits of
  /// milliseconds since 1970, `-`, the first eight hex digits of `id`, `.jpg`. The time comes first and has a fixed
  /// width, so the names sort by age. The digits of `id` keep two pictures of one millisecond apart.
  public static func name(at: Date, id: UUID) -> String {
    let since: Double = (at.timeIntervalSince1970 * 1000).rounded(.down)
    let digits = String(Int(min(max(0, since), 9_999_999_999_999)))
    let zeros = String(repeating: "0", count: 13 - digits.count), tail = id.uuidString.prefix(8).lowercased()
    return "after-\(zeros)\(digits)-\(tail).jpg"
  }

  /// Whether `name` is one that `name(at:id:)` makes, to the letter.
  public static func isName(_ name: String) -> Bool {
    let u = Array(name.utf8)
    guard u.count == 32, name.hasPrefix("after-"), name.hasSuffix(".jpg"), u[19] == UInt8(ascii: "-") else { return false }
    let digit = { (c: UInt8) -> Bool in c >= UInt8(ascii: "0") && c <= UInt8(ascii: "9") }
    return u[6..<19].allSatisfy(digit) && u[20..<28].allSatisfy { digit($0) || ($0 >= UInt8(ascii: "a") && $0 <= UInt8(ascii: "f")) }
  }

  /// Of a folder's `names`, the pictures taken after acts that are over `ceiling`, oldest first: all of them but
  /// the newest `ceiling`. Never a name of another shape, however many of those there are: a look is not held to
  /// this, and nor is any other file.
  public static func over(_ names: [String], ceiling: Int = AfterPictures.ceiling) -> [String] {
    Array(names.filter(isName).sorted().dropLast(max(0, ceiling)))
  }
}
