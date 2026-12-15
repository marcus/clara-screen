import AppKit
import ApplicationServices
import ScreenCore

/// All operations are synchronous. Only Content.text can carry clipboard text.
/// The caller owns action policy and delivery, including any Runner error details.
struct Clipboard {
  enum Restoration: String {
    case unchanged, restored, skippedChanged, failed, notRequested
  }

  enum Code: String, Error {
    case busy, accessDenied, unreadable, tooLarge, changed, sendFailed, timeout, writeFailed, restoreFailed
    /// The board holds an item marked transient or concealed, so it was not saved and nothing was sent or staged.
    /// Apart from `busy`, which is another clipboard call at work: that one is over in a moment, and this lasts
    /// for as long as the item is on the board.
    case marked
  }

  struct Failure: Error {
    let code: Code
    let restoration: Restoration

    init(_ code: Code, _ restoration: Restoration = .unchanged) {
      self.code = code
      self.restoration = restoration
    }
  }

  struct Content {
    let text: String?
    let types: [String]?
    let restoration: Restoration
    /// The board holds an item marked concealed, and nothing of it was read (`read`).
    var concealed = false
  }

  /// The marks an app puts on what it writes to say that it is not the person's to keep (nspasteboard.org).
  /// Transient is content that is on the board only for a moment: the text this type stages for a paste, and what
  /// another tool stages the same way. Concealed is a secret, as a password manager's copy.
  static let transientMark = NSPasteboard.PasteboardType("org.nspasteboard.TransientType")
  static let concealedMark = NSPasteboard.PasteboardType("org.nspasteboard.ConcealedType")

  /// The mark this type puts on the text it stages, beside the transient one: its own, and in it the time of the
  /// staging (`uptime`, in seconds, as text). A helper that ends between staging its text and putting the
  /// board back leaves that text there, marked transient. Without a mark of its own the next helper could not
  /// tell it from another tool's staged text, and would stand off from it for as long as it stayed.
  static let stagedMark = NSPasteboard.PasteboardType("com.opentangle.clara-screen.staged")
  /// How old a staged text is at the least when no paste owns it any more. A paste has its text on the board for
  /// seconds: the press of the menu item, the look at the field and the wait for an app that reads late
  /// (docs/clipboard.md). In this process the gate says whether a paste is in flight. For a second helper only the
  /// age can, so one minute is taken to be past every paste.
  static let stageLife: TimeInterval = 60

  /// Whether anything on the board carries `mark`. A look at type names only: no data is asked for.
  private func marked(_ mark: NSPasteboard.PasteboardType) -> Bool { board.types?.contains(mark) == true }

  /// Whether the board holds a text this type staged that no paste owns any more: it carries the type's own mark,
  /// and the time in it is more than `stageLife` ago, or ahead of the clock, which no staging of a moment ago is.
  /// Its helper ended before it put the board back. Only the mark's own data is read, never what was staged.
  ///
  /// A staging declares its types first and sets their data after (`paste`), so for a moment its mark is on the
  /// board with no data in it: that may be a paste in flight, and is not left behind. Data that is there and is no
  /// time was written by no staging, in flight or not: such a text is left behind, or it would be stood off from
  /// for as long as it stayed. A number that is not finite is no time either: one that is no number at all
  /// ("nan") would be neither ahead of the clock nor older than any age.
  private func leftBehind() -> Bool {
    guard marked(Self.stagedMark), let data = board.data(forType: Self.stagedMark), !data.isEmpty else { return false }
    guard let staged = String(data: data, encoding: .utf8).flatMap({ TimeInterval($0) }), staged.isFinite else { return true }
    let age = uptime() - staged
    return age < 0 || age > Self.stageLife
  }

  // A Copy callback can enter Runner while another Runner operation tries to paste.
  // Never wait for this lock, including on reentry from the same thread.
  private static let gate = NSLock()
  // AppKit's pasteboard is not built for two threads: a change count read on one thread while another declares
  // types or restores can crash inside AppKit. Requests run on several threads, and the reads of the count around
  // every act do not take the gate. So every use of a board in this process goes through `onBoard`. It is held
  // for one call or one short sequence, never across a send, a paste press or a sleep. No section calls another
  // today; the lock is recursive so that one that ever does cannot wait for itself.
  //
  // A section is short unless it reads data from an owner that supplies it late: AppKit waits for such an owner,
  // up to two minutes for one that never answers. Only an operation that holds the gate reads data, and it waits
  // for the lock. Everything else (the count around an act, the checks before a paste, a Copy in this app's own
  // windows) waits `moment` at most, and not at all behind a section that has already run that long, so no
  // caller's act is held up by another caller's clipboard.
  private static let boardLock = NSRecursiveLock()
  static let moment: TimeInterval = 0.05
  /// When the section that holds the board began, and how deep it is nested. Its own small lock: it is read by
  /// callers that must not wait for the board.
  private static let clock = NSLock()
  private static var heldSince: TimeInterval?
  private static var depth = 0
  /// Only a successful empty restore can explain an empty board. AppKit may see a new clear
  /// before Pasteboard Manager notices the loss of ownership, so check the generation too.
  private static var emptyRestore: (board: NSPasteboard.Name, count: Int, handle: Pasteboard)?
  /// When the person last pressed a copy or cut key of their own (Command+C or Command+X, as the input tap saw it),
  /// in system uptime. It is the one thing about a key of theirs that is kept: not which of the two it was, not
  /// where it went, in memory only, and it goes into no answer and no log. `copy` asks it, to tell a copy the
  /// person made from the one it sent.
  private static let keyLock = NSLock()
  private static var theirCopyKey: TimeInterval?
  static func sawTheirCopyKey(at time: TimeInterval = ProcessInfo.processInfo.systemUptime) { keyLock.withLock { theirCopyKey = time } }
  static var lastCopyKey: TimeInterval? { keyLock.withLock { theirCopyKey } }
  /// How long before a save a copy or cut key of the person's still counts as one since the save. An app is given
  /// this long to put a copy on the board (`copy`'s `timeoutMs`), so the copy of a key that near the save may not
  /// have been on the board yet when it was saved.
  static let copyKeyLead: TimeInterval = 0.5
  private let board: NSPasteboard
  private let maxBytes: Int
  private let pause: () -> Void
  private let afterPut: () -> Void
  private let whileEmpty: () -> Void
  private let theirCopy: () -> TimeInterval?
  private let uptime: () -> TimeInterval

  /// `afterPut` runs after each representation a restore puts back, and once more when all of them are back and
  /// the wait for AppKit begins. Tests use the board there, as another request's thread or another process can.
  /// `whileEmpty` is the wait between two looks at a board with nothing on it (`save`). A test puts there what
  /// another process was still copying.
  /// `theirCopy` is when the person last pressed a copy or cut key of their own (`lastCopyKey`). A test says it.
  /// `uptime` is the clock the time of a staging is written from and its age is read off (`stagedMark`): the
  /// system's uptime. A test sets it, so that it says how old a staged text is and waits for nothing.
  init(on board: NSPasteboard = .general, maxBytes: Int = 8 * 1024 * 1024,
       pause: @escaping () -> Void = { Thread.sleep(forTimeInterval: 0.01) },
       afterPut: @escaping () -> Void = {},
       whileEmpty: @escaping () -> Void = { Thread.sleep(forTimeInterval: 0.001) },
       theirCopy: @escaping () -> TimeInterval? = { Clipboard.lastCopyKey },
       uptime: @escaping () -> TimeInterval = { ProcessInfo.processInfo.systemUptime }) {
    self.board = board
    self.maxBytes = min(max(maxBytes, 0), 8 * 1024 * 1024)
    self.pause = pause
    self.afterPut = afterPut
    self.whileEmpty = whileEmpty
    self.theirCopy = theirCopy
    self.uptime = uptime
  }

  static func onBoard<T>(_ body: () throws -> T) rethrows -> T {
    boardLock.lock()
    entered()
    defer { left(); boardLock.unlock() }
    return try body()
  }

  /// As `onBoard` for a caller that does not hold the gate: nil when an operation keeps the board longer than
  /// `moment`. A section that has already run that long is reading late data and will not end soon, so nothing
  /// queues behind it: the answer is nil at once. The thread that holds that section is not behind it, and gets in.
  static func onBoardIfFree<T>(_ body: () throws -> T) rethrows -> T? {
    guard heldLong ? boardLock.try() : boardLock.lock(before: Date().addingTimeInterval(moment)) else { return nil }
    entered()
    defer { left(); boardLock.unlock() }
    return try body()
  }

  private static func entered() {
    clock.lock(); defer { clock.unlock() }
    if depth == 0 { heldSince = ProcessInfo.processInfo.systemUptime }
    depth += 1
  }

  private static func left() {
    clock.lock(); defer { clock.unlock() }
    depth -= 1
    if depth == 0 { heldSince = nil }
  }

  private static var heldLong: Bool {
    clock.lock(); defer { clock.unlock() }
    guard let heldSince else { return false }
    return ProcessInfo.processInfo.systemUptime - heldSince > moment
  }

  /// Copy of a selection in one of this app's own windows, from the menu or by its shortcut. AppKit writes the
  /// general pasteboard for it on the main thread, so it takes the board as every other use in this process does.
  /// False when an agent's operation holds the board: nothing was copied then, and the main thread did not wait.
  /// `responder` is the one that takes the copy, as the caller found it and asked whether it has something to copy.
  @MainActor static func copySelection(to responder: Any?, from sender: Any?) -> Bool {
    copySelection { NSApp.sendAction(#selector(NSText.copy(_:)), to: responder, from: sender) }
  }

  /// The copy itself is `send`, so that a test can stand in for AppKit.
  static func copySelection(_ send: () -> Bool) -> Bool { onBoardIfFree(send) ?? false }

  private var boardCount: Int { Self.onBoard { board.changeCount } }

  /// How often this thread has itself replaced a board's contents, or had an app replace them with a Copy it
  /// sent. `trackingChanges` falls back on it when it cannot look at the count, so an act's own paste or copy is
  /// reported whatever another caller is doing.
  private static var ownWrites: Int {
    get { Thread.current.threadDictionary["clara-screen.clipboard.writes"] as? Int ?? 0 }
    set { Thread.current.threadDictionary["clara-screen.clipboard.writes"] = newValue }
  }

  private var canRead: Bool {
    if #available(macOS 15.4, *), board.name == .general {
      return Self.onBoard { board.accessBehavior == .alwaysAllow }
    }
    return true
  }

  func read(includeTypes: Bool = false) -> Result<Content, Failure> {
    guard Self.gate.try() else { return .failure(Failure(.busy)) }
    defer { Self.gate.unlock() }
    guard canRead else { return .failure(Failure(.accessDenied)) }
    return Self.onBoard {
      let count = board.changeCount
      // An item marked concealed is a secret. It is not read, and the answer says only that it is there: no text,
      // no length and no type names, since what is returned here goes into an agent's answer and onto its trail.
      let result: Result<Content, Code> = marked(Self.concealedMark)
        ? .success(Content(text: nil, types: nil, restoration: .notRequested, concealed: true))
        : contents(includeTypes: includeTypes)
      guard board.changeCount == count else { return .failure(Failure(.changed, .skippedChanged)) }
      return result.mapError { Failure($0) }
    }
  }

  /// Intentional replacement. No read access to the previous contents is required.
  func write(_ text: String) -> Result<Void, Failure> {
    guard Self.gate.try() else { return .failure(Failure(.busy)) }
    defer { Self.gate.unlock() }
    guard text.utf8.count <= maxBytes else { return .failure(Failure(.tooLarge)) }
    return Self.onBoard {
      Self.ownWrites += 1
      let count = board.declareTypes([.string], owner: nil)
      guard board.changeCount == count, board.setString(text, forType: .string),
            board.changeCount == count else { return .failure(Failure(.writeFailed, .notRequested)) }
      return .success(())
    }
  }

  /// A Copy whose sender has no place to take a last look from, as in most tests: see `copy(send:)`.
  func copy(includeTypes: Bool = false, timeoutMs: Int = 500,
            sendCopy: () throws -> Void) -> Result<Content, Failure> {
    copy(includeTypes: includeTypes, timeoutMs: timeoutMs, send: { _ in try sendCopy() })
  }

  /// Whether the person pressed a copy or cut key of their own since `began`, or in the `copyKeyLead` before it.
  private func theyCopied(since began: TimeInterval) -> Bool {
    theirCopy().map { $0 >= began - Self.copyKeyLead } ?? false
  }

  /// Send once after preflight. A throw means delivery cannot be attributed, so
  /// never read or roll back a coincident change in that case.
  ///
  /// The first change of the board after the save is taken for the Copy that was sent, and macOS does not say who
  /// made a change. So a change this cannot tie to its own Copy is neither returned as the selection nor restored
  /// over, as far as it can tell:
  /// - `send` is given a look, `ours`, to take last, right before Copy goes out. It is false once the board is no
  ///   longer the one that was saved, or the person pressed a copy or cut key of their own since the save. The
  ///   sender then sends nothing and throws. The same look is taken here before the sender is called.
  /// - A copy or cut key of theirs between the save and the restore makes the change theirs: what is on the board
  ///   is not read, not returned and not replaced, whichever copy it is.
  /// - A key of theirs in the half second before the call is asked for first, before the save: the save reads
  ///   everything on the board, and what is on it may be the copy they just made.
  /// The answer is `changed` each time. A copy the person makes without such a key (a menu, a button, another
  /// tool) is not seen, and is still taken for the selection (docs/clipboard.md).
  func copy(includeTypes: Bool = false, timeoutMs: Int = 500,
            send: (_ ours: @escaping () -> Bool) throws -> Void) -> Result<Content, Failure> {
    guard Self.gate.try() else { return .failure(Failure(.busy)) }
    defer { Self.gate.unlock() }
    guard canRead else { return .failure(Failure(.accessDenied)) }
    let began = ProcessInfo.processInfo.systemUptime
    // Asked before the save, which reads everything on the board: after a key of theirs this near, what is on it
    // may be the copy they just made. Nothing is read and nothing is sent.
    guard !theyCopied(since: began) else { return .failure(Failure(.changed, .unchanged)) }
    let original: Int
    let saved: [NSPasteboardItem]
    switch save() {
    case .failure(let failure): return .failure(failure)
    case .success(let was): (original, saved) = was
    }
    // What a look saw, kept for the answer: the board had moved, or only their key had come. Neither is ever
    // taken back, so a look that said no says no from then on.
    final class Seen { var moved = false, key = false }
    let seen = Seen()
    let ours: () -> Bool = { [self] in
      if boardCount != original { seen.moved = true } else if theyCopied(since: began) { seen.key = true }
      return !seen.moved && !seen.key
    }
    // Nothing was sent, so nothing of this call's is on the board: `unchanged` unless the board itself moved.
    let theirs = { Failure(.changed, seen.moved ? .skippedChanged : .unchanged) }
    guard ours() else { return .failure(theirs()) }
    do { try send(ours) } catch {
      if seen.moved || seen.key { return .failure(theirs()) }
      guard boardCount != original else { return .failure(Failure(.sendFailed, .unchanged)) }
      Self.ownWrites += 1
      return .failure(Failure(.sendFailed, .skippedChanged))
    }
    // A sender that was told no and came back all the same may have sent. Whatever is on the board is left there.
    guard !seen.moved, !seen.key else { return .failure(Failure(.changed, .skippedChanged)) }

    // AppKit can advance the count multiple times during a single Copy. Pin
    // the first different value observed and never follow a later generation.
    let deadline = ContinuousClock.now + .milliseconds(min(max(timeoutMs, 0), 2000))
    var observed = boardCount
    while observed == original && ContinuousClock.now < deadline {
      pause()
      observed = boardCount
    }
    guard observed != original else { return .failure(Failure(.timeout)) }
    Self.ownWrites += 1   // The Copy this thread sent changed the board, whether or not it is put back below.
    // A copy or cut key of theirs since the save: this change is theirs, or theirs is on its way. Not read.
    guard !theyCopied(since: began) else { return .failure(Failure(.changed, .skippedChanged)) }
    pause() // Give the owner a chance to finish supplying the declared data.
    let copied = Self.onBoard { board.changeCount == observed ? contents(includeTypes: includeTypes) : nil }
    guard let result = copied else { return .failure(Failure(.changed, .skippedChanged)) }
    // And once more before anything is put back over it: their key may have come while the copy was read.
    guard !theyCopied(since: began) else { return .failure(Failure(.changed, .skippedChanged)) }
    let status = restore(saved, replacing: observed)
    guard status != .skippedChanged else { return .failure(Failure(.changed, status)) }
    switch result {
    case .failure(let code): return .failure(Failure(code, status))
    case .success(let value):
      guard status == .restored else { return .failure(Failure(.restoreFailed, status)) }
      return .success(Content(text: value.text, types: value.types, restoration: status))
    }
  }

  struct Paste {
    let path: String?
    let restoration: Restoration
  }

  /// What an app is given to read the staged text once the press came back, where nobody saw the text arrive.
  static let readTime: TimeInterval = 0.12

  /// How much longer the staged text stays on the board once `shown` has answered, `sincePress` after the press
  /// came back: no longer where the text was seen, and otherwise what is left of `readTime`.
  static func readWait(shown: Bool, sincePress: TimeInterval) -> TimeInterval {
    shown ? 0 : max(0, readTime - sincePress)
  }

  /// A paste that nobody reads back: the board is put back `readTime` after a press.
  func paste(_ text: String, pressPaste: () -> String?) -> Result<Paste, Failure> {
    paste(text, press: { _ in pressPaste() }, shown: { false })
  }

  /// `press` runs with the text on the board, and answers the path of what it pressed or nil when it pressed
  /// nothing. It is given `staged`: whether the board is still the one the text was put on, for a last look before
  /// the press. Somebody who copies between the staging and the press moves the count, and the app would paste
  /// their copy.
  ///
  /// After a press, `shown` is asked with the text still on the board, and answers whether the caller saw the text
  /// arrive where it was meant to go. The board is put back when it answers: at once where the text was seen, and
  /// otherwise no sooner than `readTime` after the press came back. An app can read the board a moment after its
  /// press was answered, and what it reads then must still be the text and not what the board held before.
  func paste(_ text: String, press: (_ staged: () -> Bool) -> String?, shown: () -> Bool) -> Result<Paste, Failure> {
    guard Self.gate.try() else { return .failure(Failure(.busy)) }
    defer { Self.gate.unlock() }
    guard canRead else { return .failure(Failure(.accessDenied)) }
    guard text.utf8.count <= maxBytes else { return .failure(Failure(.tooLarge)) }
    let saved: [NSPasteboardItem]
    switch save() {
    case .failure(let failure): return .failure(failure)
    case .success(let was): saved = was.items
    }
    let transient = Self.transientMark, own = Self.stagedMark
    let (count, staged) = Self.onBoard {
      Self.ownWrites += 1
      let count = board.declareTypes([.string, transient, own], owner: nil)
      return (count, board.changeCount == count && board.setData(Data(), forType: transient)
        && board.changeCount == count && board.setData(Data(String(uptime()).utf8), forType: own)
        && board.changeCount == count && board.setString(text, forType: .string) && board.changeCount == count)
    }
    guard staged else { return .failure(Failure(.writeFailed, restore(saved, replacing: count))) }
    let path = press { Self.onBoard { board.changeCount == count } }
    // Preserve the delivery result even if cleanup fails. Retrying could paste twice.
    if path != nil {
      let pressed = ProcessInfo.processInfo.systemUptime
      let seen = shown()
      let left = Self.readWait(shown: seen, sincePress: ProcessInfo.processInfo.systemUptime - pressed)
      if left > 0 { Thread.sleep(forTimeInterval: left) }
    }
    return .success(Paste(path: path, restoration: restore(saved, replacing: count)))
  }

  private func contents(includeTypes: Bool) -> Result<Content, Code> {
    guard let items = board.pasteboardItems else { return .failure(.unreadable) }
    var types = [String]()
    var seen = Set<String>()
    var typeBudget = 64 * 1024
    var textBudget = maxBytes
    var strings = [String]()
    for item in items {
      if includeTypes {
        for type in item.types where seen.insert(type.rawValue).inserted {
          typeBudget -= type.rawValue.utf8.count + 1
          guard typeBudget >= 0 else { return .failure(.tooLarge) }
          types.append(type.rawValue)
        }
      }
      guard item.types.contains(.string) else { continue }
      guard let string = item.string(forType: .string) else { return .failure(.unreadable) }
      textBudget -= string.utf8.count + (strings.isEmpty ? 0 : 1)
      guard textBudget >= 0 else { return .failure(.tooLarge) }
      strings.append(string)
    }
    return .success(Content(text: strings.isEmpty ? nil : strings.joined(separator: "\n"),
                            types: includeTypes ? types : nil, restoration: .notRequested))
  }

  /// The board's count and everything on it, as one look that nothing in this process can come between.
  ///
  /// Another process can. It writes the board in two steps, a clear and then what was copied, and between the two
  /// the board has nothing on it. A save that took that for the owner's board had the restore put nothing back,
  /// over the copy that had arrived by then. Nothing on a board says that more is coming, so a board with nothing
  /// on it is looked at again until it holds something, for `moment` at most. One that stays empty that long is
  /// empty. A board that this process left empty itself is saved at first sight: its last restore still owns it,
  /// so nobody has cleared it since, and the wait is paid once after another's clear and not on every paste.
  ///
  /// A board that is marked transient or concealed is not saved at all, and the answer is `marked` with nothing
  /// read from it. What is on it is not the person's to put back: a tool's staged text would go back to them as
  /// their own, over what that tool was about to put back, and a secret would be read and written again under a new
  /// count and owner. So a paste stages and presses nothing there, and a copy sends nothing. The text this type
  /// stages carries the transient mark itself, so a second helper stands off from it the same way.
  ///
  /// One marked board is saved all the same: a text this type staged itself that no paste owns any more
  /// (`leftBehind`), with no concealed item beside it. What the person had before it is gone, and standing off
  /// would last until somebody wrote the board. It is saved and put back as any content is, which is what was
  /// done with it before marked boards were stood off from.
  private func save() -> Result<(count: Int, items: [NSPasteboardItem]), Failure> {
    var deadline: ContinuousClock.Instant?
    while true {
      let (look, cleared): (Result<(count: Int, items: [NSPasteboardItem]), Failure>, Bool) = Self.onBoard {
        let count = board.changeCount
        if marked(Self.concealedMark) || (marked(Self.transientMark) && !leftBehind()) { return (.failure(Failure(.marked)), false) }
        switch snapshot() {
        case .failure(let code): return (.failure(Failure(code)), false)
        case .success(let items):
          guard board.changeCount == count else { return (.failure(Failure(.changed, .skippedChanged)), false) }
          return (.success((count, items)), items.isEmpty && !leftEmpty(at: count))
        }
      }
      guard cleared else { return look }
      // The moment begins with the first look that finds nothing, so such a board always gets a second look,
      // however long the first one took.
      if let deadline {
        guard ContinuousClock.now < deadline else { return look }
      } else {
        deadline = ContinuousClock.now + .milliseconds(Int(Self.moment * 1000))
      }
      whileEmpty()
    }
  }

  private func leftEmpty(at count: Int) -> Bool {
    guard let last = Self.emptyRestore, last.board == board.name, last.count == count else { return false }
    return PasteboardSynchronize(last.handle).contains(.clientIsOwner)
  }

  /// Materialize every representation into fresh writable items before mutation.
  /// AppKit exposes no size preflight for an individual promised representation.
  private func snapshot() -> Result<[NSPasteboardItem], Code> {
    guard let items = board.pasteboardItems else { return .failure(.unreadable) }
    var saved = [NSPasteboardItem]()
    var remaining = maxBytes
    var typeBudget = 64 * 1024
    for item in items {
      let types = item.types
      guard !types.isEmpty else { return .failure(.unreadable) }
      let clone = NSPasteboardItem()
      for type in types {
        typeBudget -= type.rawValue.utf8.count + 1
        guard typeBudget >= 0 else { return .failure(.tooLarge) }
        guard let data = item.data(forType: type) else { return .failure(.unreadable) }
        remaining -= data.count
        guard remaining >= 0 else { return .failure(.tooLarge) }
        guard clone.setData(data, forType: type) else { return .failure(.unreadable) }
      }
      guard clone.types == types else { return .failure(.unreadable) }
      saved.append(clone)
    }
    return .success(saved)
  }

  private func restore(_ saved: [NSPasteboardItem], replacing count: Int) -> Restoration {
    // AppKit adds plain-text flavors to rich-only items on writeObjects.
    // Restore the exact bytes through Pasteboard Manager. There is no atomic
    // compare-and-clear, so check immediately before claiming the board.
    // One section from the check to the last representation, so no other thread of this process reads the board
    // half restored.
    let (status, handle): (Restoration, Pasteboard?) = Self.onBoard {
      var handle: Pasteboard?
      guard PasteboardCreate(board.name.rawValue as CFString, &handle) == noErr,
            let handle else { return (.failed, nil) }
      guard board.changeCount == count else { return (.skippedChanged, nil) }
      guard PasteboardClear(handle) == noErr else { return (.failed, nil) }
      Self.ownWrites += 1
      let status = put(saved, on: handle)
      // This clear advances the count once. Never learn the count from a later AppKit read,
      // which could already be looking at somebody else's clear.
      Self.emptyRestore = saved.isEmpty && status == .restored ? (board.name, count &+ 1, handle) : nil
      return (status, handle)
    }
    // Once cleared, the board is no longer the one that was staged, however the rest went: wait for AppKit.
    if let handle {
      if status == .restored { afterPut() }
      awaitAppKit(past: count, showing: status == .restored ? saved : nil, on: handle)
    }
    return status
  }

  private func put(_ saved: [NSPasteboardItem], on handle: Pasteboard) -> Restoration {
    for (index, item) in saved.enumerated() {
      guard let id = PasteboardItemID(bitPattern: index + 1) else { return .failed }
      for type in item.types {
        guard let data = item.data(forType: type) else { return .failed }
        guard PasteboardSynchronize(handle).contains(.clientIsOwner) else { return .skippedChanged }
        guard PasteboardPutItemFlavor(handle, id, type.rawValue as CFString, data as CFData, []) == noErr
        else { return .failed }
        afterPut()
      }
    }
    return PasteboardSynchronize(handle).contains(.clientIsOwner) ? .restored : .skippedChanged
  }

  /// AppKit hears of a write it did not make itself a moment late: well under a millisecond on a quiet Mac, a few
  /// under load. Until it does, this process still reads the board that the restore just replaced, at its old count.
  /// An operation that starts in that moment saves the staged text as the owner's and later puts that back, and a
  /// read returns it. So wait for the count to move.
  ///
  /// The count moves once, when the board is cleared, and the items go back after that. A read of the board in
  /// between leaves AppKit holding the part that was back by then, at the new count, for some milliseconds: the
  /// next operation would save that part as the owner's. This type's own reads cannot land there (`onBoard`), but
  /// nothing stops one made around it. So after a restore, wait as well until AppKit shows every item with every
  /// representation that went back.
  ///
  /// Someone else may write the board right after the restore. Their content is what AppKit will show then, and
  /// the items that went back never will be, so from there on the count alone is waited for.
  ///
  /// The board itself is right either way, so a wait that runs out leaves the restore as it was reported.
  private func awaitAppKit(past count: Int, showing saved: [NSPasteboardItem]?, on handle: Pasteboard) {
    var saved = saved
    let deadline = ContinuousClock.now + .milliseconds(250)
    while true {
      // One look, as one section: does AppKit show it, and if not, is the board still ours to wait for.
      let (shown, ours): (Bool, Bool) = Self.onBoard {
        if appKitShows(past: count, saved) { return (true, true) }
        return (false, saved == nil || PasteboardSynchronize(handle).contains(.clientIsOwner))
      }
      if shown { return }
      if !ours { saved = nil; continue }
      guard ContinuousClock.now < deadline else {
        return log("clipboard: AppKit had not caught up with a replaced pasteboard after 250 ms")
      }
      Thread.sleep(forTimeInterval: 0.0005)
    }
  }

  private func appKitShows(past count: Int, _ saved: [NSPasteboardItem]?) -> Bool {
    guard board.changeCount != count else { return false }
    guard let saved else { return true }
    let shown = board.pasteboardItems ?? []
    // Every item with every representation that went back, rather than an exact match: a precaution, should the
    // system ever show a representation it derives from another. A part of the board always lacks one of them.
    return shown.count == saved.count && zip(shown, saved).allSatisfy { Set($0.types).isSuperset(of: $1.types) }
  }
}

extension Clipboard {
  /// Count movement includes transient writes even if the original bytes are back. An act never waits for another
  /// caller's clipboard operation to report this: when it cannot look at the count within `moment`, it reports
  /// what it wrote itself and nothing else.
  func trackingChanges(_ body: () throws -> JSON) throws -> JSON {
    let before = Self.onBoardIfFree { board.changeCount }
    let wrote = Self.ownWrites
    func changed() -> Bool {
      if Self.ownWrites != wrote { return true }
      guard let before, let after = Self.onBoardIfFree({ board.changeCount }) else { return false }
      return after != before
    }
    do {
      var result = try body()
      if changed() { result["clipboard_changed"] = true }
      return result
    } catch var error as ScreenError {
      if changed() { error.extra["clipboard_changed"] = true }
      throw error
    }
  }

  func handle(_ request: Request, send: (ActRequest) throws -> Void) throws -> JSON {
    let types = try request.flag("include_types", default: false)
    var deliveryError: ErrorCode?
    return try trackingChanges {
      do {
        let content: Content
        switch request.string("action") {
        case "read":
          content = try read(includeTypes: types).get()
        case "write":
          try write(request.require(request.string("text"), "text")).get()
          return ["restoration": Restoration.notRequested.rawValue]
        case "copy":
          var act = ActRequest(op: .keys, window: try request.require(request.windowID("window"), "window"))
          act.lease = try request.require(request.string("lease"), "lease")
          if request.raw["expected_facts"] != nil {
            act.expectedFacts = try request.require(request.object("expected_facts"), "target facts")
            act.generation = try request.require(request.int("generation"), "generation")
          }
          act.systemChrome = false
          act.keys = [try Keys.parseCombo("cmd+c")]
          content = try copy(includeTypes: types) { ours in
            // The act asks this last, right before Copy goes out (ActRequest.beforeSend). What it throws is the
            // act's refusal, and the answer says `changed`.
            act.beforeSend = { if !ours() { throw ScreenError(.failed, "the clipboard is not the one that was saved for this copy") } }
            do { try send(act) } catch let error as ScreenError {
              deliveryError = error.code
              throw error
            }
          }.get()
        default: throw ScreenError(.badRequest, "clipboard needs read, write or copy")
        }
        var reply: JSON = ["restoration": content.restoration.rawValue]
        reply["text"] = content.text
        reply["types"] = content.types
        if content.concealed { reply["concealed"] = true }
        return reply
      } catch let failure as Failure {
        let code: ErrorCode = deliveryError ?? (failure.code == .timeout ? .timeout :
          failure.code == .accessDenied ? .noGrant : .failed)
        throw ScreenError(code, "Clipboard operation failed", retryable: false,
                          extra: ["clipboard_code": failure.code.rawValue, "restoration": failure.restoration.rawValue])
      }
    }
  }
}
