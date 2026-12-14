import AppKit

extension NSPasteboard {
  /// The items once AppKit has caught up with a write made through Pasteboard Manager (a restore, or a test's seed).
  /// Straight after one, AppKit can still report the board as it last saw it: on a quiet Mac a cleared board shows one
  /// item with no types for under a millisecond, about one read in ten, and a busy runner takes longer and has missed
  /// a seed too. So an assert on `pasteboardItems` right after such a write fails now and then. This waits until the
  /// items are what the caller expects (none, unless `settled` says otherwise), two seconds at most, and returns what
  /// is there then.
  func settledItems(within seconds: TimeInterval = 2,
                    until settled: ([NSPasteboardItem]) -> Bool = { $0.isEmpty }) -> [NSPasteboardItem]? {
    let deadline = Date().addingTimeInterval(seconds)
    while let items = pasteboardItems, !settled(items), Date() < deadline { Thread.sleep(forTimeInterval: 0.01) }
    return pasteboardItems
  }
}
