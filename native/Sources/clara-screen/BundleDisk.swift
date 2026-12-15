// What AppKindRules asks of a bundle on a disk: whether a folder lies at a path, and the folders that lie in one.
//
// Both are answered from inside the bundle. Its root is resolved first: a bundle that is reached through a link is
// still its own bundle, and "inside" is judged against where it really lies. A path is then taken from that root
// one name at a time, and each name is looked at without being followed. A link is followed only where it names a
// place inside the bundle: by a path from the folder it lies in that does not lead above the root, or by a path
// from the root of the disk that starts with the bundle's root. Any other link is taken for nothing, so that no
// look goes to a folder the bundle merely points at. Only a folder counts: a plain file, a pipe or a device of the
// right name is nothing. A folder is listed up to a fixed number of names and not walked.
import Foundation
import ScreenCore

struct BundleDisk {
  /// Where the bundle lies once every link on the way to it is resolved: the start of every path here. It is not
  /// looked at itself.
  let root: String
  /// The bundle's root as the system named it, which may be a link or lead through one.
  let named: String
  /// The most links that one path is led through: as many as the system itself follows on the way to one place.
  static let links = Int(MAXSYMLINKS)

  init(root named: String) {
    self.named = named
    if let real = realpath(named, nil) {
      root = String(cString: real)
      free(real)
    } else {
      root = named
    }
  }

  /// What is left of `path` below the bundle's root, for a path from the root of the disk that starts with the
  /// bundle's root under either of its names. Nil for a path that starts anywhere else.
  private func below(_ path: String) -> String? {
    for top in [root, named] {
      if path == top { return "" }
      if path.hasPrefix(top + "/") { return String(path.dropFirst(top.count + 1)) }
    }
    return nil
  }

  /// Where the folder at `path` lies on the disk, or nil when no folder lies there by the rules above.
  func folder(_ path: String) -> String? {
    // The names still to take, the next one last, and the folders taken so far, each one a folder itself.
    var ahead = Array(path.split(separator: "/").map(String.init).reversed())
    var taken: [String] = [], links = 0
    while let name = ahead.popLast() {
      if name == "." { continue }
      if name == ".." {
        guard !taken.isEmpty else { return nil }
        taken.removeLast()
        continue
      }
      let at = ([root] + taken + [name]).joined(separator: "/")
      var info = stat()
      guard lstat(at, &info) == 0 else { return nil }
      switch info.st_mode & S_IFMT {
      case S_IFDIR:
        taken.append(name)
      case S_IFLNK:
        links += 1
        guard links <= Self.links, var to = try? FileManager.default.destinationOfSymbolicLink(atPath: at), !to.isEmpty else { return nil }
        if to.hasPrefix("/") {
          guard let rest = below(to) else { return nil }
          to = rest
          taken = []
        }
        ahead += to.split(separator: "/").map(String.init).reversed()
      default:
        return nil
      }
    }
    return ([root] + taken).joined(separator: "/")
  }

  func isFolder(_ path: String) -> Bool { folder(path) != nil }

  /// The names of the folders that lie directly in the folder at `path`. Nothing for a folder that is not there,
  /// and nothing for one that holds more than AppKindRules.helperEntries names: its listing ends at the first name
  /// past that number.
  func folders(in path: String) -> [String] {
    guard let at = folder(path) else { return [] }
    // Every name on the way was just seen to be a folder. Should one have been changed since, the open follows no
    // link in its last name, takes nothing but a folder, and does not wait for what is not one.
    let descriptor = open(at, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
    guard descriptor >= 0 else { return [] }
    guard let listing = fdopendir(descriptor) else { close(descriptor); return [] }
    defer { closedir(listing) }
    let names = AppKindRules.names(most: AppKindRules.helperEntries) {
      while let entry = readdir(listing) {
        let name = withUnsafePointer(to: &entry.pointee.d_name) {
          $0.withMemoryRebound(to: CChar.self, capacity: Int(entry.pointee.d_namlen) + 1) { String(cString: $0) }
        }
        if name != ".", name != ".." { return name }
      }
      return nil
    }
    return (names ?? []).filter { isFolder("\(path)/\($0)") }
  }
}
