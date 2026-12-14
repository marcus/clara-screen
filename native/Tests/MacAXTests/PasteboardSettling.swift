import AppKit

extension NSPasteboard {
  /// The items once the board has settled. Right after a restore to empty, AppKit can still report the cleared board's
  /// last item for a few milliseconds (about one read in sixteen on a quiet Mac, more on a busy runner), so an assert
  /// on `pasteboardItems` straight after it fails now and then. The string is already gone by then.
  func settledItems(within seconds: TimeInterval = 2) -> [NSPasteboardItem]? {
    let deadline = Date().addingTimeInterval(seconds)
    while let items = pasteboardItems, !items.isEmpty, Date() < deadline { Thread.sleep(forTimeInterval: 0.01) }
    return pasteboardItems
  }
}
