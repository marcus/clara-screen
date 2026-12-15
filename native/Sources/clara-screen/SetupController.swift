import AppKit
import ScreenCore
import SwiftUI

/// The existing helper owns the menu, window and guide. No second server or
/// launch job, and no setup timers or permission prompts during normal service.
@MainActor
final class SetupController: NSObject, NSApplicationDelegate, NSWindowDelegate, NSMenuItemValidation, ObservableObject {
  @Published private(set) var state: OnboardingState
  @Published private(set) var testing = false
  @Published private(set) var settingLogin = false
  @Published private(set) var message: String?
  @Published private(set) var stopped = false
  @Published private(set) var leasedWindowCount: Int?
  @Published private(set) var installingSkill = false
  @Published private(set) var skillMessage: String?
  private(set) lazy var updater = UpdaterController()
  private let watch: GrantWatch
  private let loginItem: LoginItem
  private let checkAtLaunch: Bool
  private let explicitSetup: Bool
  private var item: NSStatusItem?
  private var window: NSWindow?
  private var guide: NSPanel?
  private var timer: Timer?
  private var sampling = false
  private var lastSample = Date.distantPast
  private var lastConnectionTest = Date.distantPast
  private var agentsVisible: Bool {
    let tabs = window?.contentViewController as? PreferencesTabs
    return tabs?.selectedTabViewItemIndex == PreferencesTabs.Pane.agents.rawValue
  }
  private let resumeKey = "ReopenSetupAfterRestart"

  init(watch: GrantWatch, checkAtLaunch: Bool, explicitSetup: Bool, loginItem: LoginItem = SetupDiagnostics.loginItem) {
    PreferencesState.register()
    self.loginItem = loginItem
    self.state = SetupDiagnostics.initial(loginStatus: loginItem.status)
    self.watch = watch
    self.checkAtLaunch = checkAtLaunch
    self.explicitSetup = explicitSetup
  }

  func applicationDidFinishLaunching(_ notification: Notification) {
    installMenus()
    let status = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
    status.button?.image = NSImage(systemSymbolName: "cursorarrow.rays", accessibilityDescription: "Clara Screen")
    status.button?.toolTip = "Clara Screen"
    let menu = NSMenu()
    addAppCommands(to: menu)
    status.menu = menu
    item = status
    if explicitSetup || UserDefaults.standard.bool(forKey: resumeKey) {
      UserDefaults.standard.removeObject(forKey: resumeKey)
      show()
    } else if checkAtLaunch {
      if state.needsMove { show() }
      else { refresh(test: true, openIfNeeded: true) }
    }
  }

  func applicationDidBecomeActive(_ notification: Notification) {
    refreshLogin()
  }

  func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
    showSettings()
    return false
  }

  private func addAppCommands(to menu: NSMenu) {
    menu.addItem(withTitle: "Settings…", action: #selector(showSettings), keyEquivalent: ",").target = self
    if updater.configuration != .localSource && updater.configuration != .standalone {
      let check = menu.addItem(withTitle: "Check for Updates…", action: #selector(checkForUpdates), keyEquivalent: "")
      check.target = self
      check.toolTip = updater.disabledReason
      check.isEnabled = updater.canCheckForUpdates
    }
    if !managedByLaunchd {
      menu.addItem(.separator())
      menu.addItem(withTitle: "Quit Clara Screen", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
    }
  }

  func validateMenuItem(_ item: NSMenuItem) -> Bool {
    if item.action == #selector(copySelection(_:)) { return Self.canCopy(copyResponder(item)) }
    return item.action != #selector(checkForUpdates) || updater.canCheckForUpdates
  }

  /// The responder that takes AppKit's `copy:` for a sender: the one the key window's responder chain gives. A
  /// test names its own.
  var copyResponder: @MainActor (Any?) -> Any? = { NSApp.target(forAction: #selector(NSText.copy(_:)), to: nil, from: $0) }
  /// What the person hears when Copy could not run. A test counts it.
  var refuseCopy: @MainActor () -> Void = { NSSound.beep() }

  /// Whether a responder that takes `copy:` has something to copy. AppKit asks that of a menu item's target before
  /// it enables the item. The Copy item is aimed at this controller, so AppKit asks here, and the question goes on
  /// to the responder as AppKit puts it: with an item whose action is `copy:`. A text view answers false while
  /// nothing is selected. A responder that takes no such question is taken to have something.
  static func canCopy(_ responder: Any?) -> Bool {
    let copy = #selector(NSText.copy(_:))
    guard let responder = responder as? NSObject, responder.responds(to: copy) else { return false }
    let asked = NSMenuItem(title: "Copy", action: copy, keyEquivalent: "")
    if responder.responds(to: #selector(NSMenuItemValidation.validateMenuItem(_:))) {
      return (responder as AnyObject).validateMenuItem(asked)
    }
    if responder.responds(to: #selector(NSUserInterfaceValidations.validateUserInterfaceItem(_:))) {
      return (responder as AnyObject).validateUserInterfaceItem(asked)
    }
    return true
  }

  /// Copy goes through `Clipboard`, which keeps AppKit's write of the selection apart from an agent's paste on
  /// another thread. When an agent's operation holds the board, nothing is copied and the Mac beeps. It is sent
  /// to the responder that was asked whether it has something to copy, and only when it has.
  @objc func copySelection(_ sender: Any?) {
    let responder = copyResponder(sender)
    guard Self.canCopy(responder), Clipboard.copySelection(to: responder, from: sender) else { return refuseCopy() }
  }

  @objc private func checkForUpdates() { updater.checkForUpdates() }

  /// The Edit menu's commands. Copy is the app's own action, aimed at this controller (`copySelection`).
  func addEditCommands(to menu: NSMenu) {
    menu.addItem(withTitle: "Copy", action: #selector(copySelection(_:)), keyEquivalent: "c").target = self
    menu.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
  }

  private func installMenus() {
    let menu = NSMenu()
    func submenu(_ title: String) -> NSMenu {
      let child = NSMenu(title: title)
      menu.addItem(withTitle: title, action: nil, keyEquivalent: "").submenu = child
      return child
    }
    addAppCommands(to: submenu("Clara Screen"))
    addEditCommands(to: submenu("Edit"))
    let windows = submenu("Window")
    windows.addItem(withTitle: "Minimize", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
    windows.addItem(withTitle: "Close", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
    NSApp.mainMenu = menu
    NSApp.windowsMenu = windows
  }

  /// Explicit setup requests and the floating guide return to Permissions.
  func show() { present(.permissions) }

  @objc private func showSettings() { present(nil) }

  private func present(_ pane: PreferencesTabs.Pane?) {
    guide?.close()
    refreshLogin()
    if window == nil {
      let w: NSWindow
      if state.needsMove {
        w = NSWindow(contentViewController: NSHostingController(rootView: SetupView(controller: self)))
        w.title = "Clara Screen Setup"
      } else {
        let tabs = PreferencesTabs()
        let grants = watch.read()
        let initial = pane ?? (grants.ax && grants.screen ? .general : .permissions)
        tabs.configure(self, initial: initial)
        w = NSWindow(contentViewController: tabs)
        w.title = initial.title
        w.toolbarStyle = .preference
        w.toolbar?.displayMode = .iconAndLabel
        tabs.resize(w)
      }
      w.styleMask = [.titled, .closable, .miniaturizable]
      w.isReleasedWhenClosed = false
      w.delegate = self
      w.center()
      window = w
    } else if let pane, let tabs = window?.contentViewController as? PreferencesTabs {
      tabs.selectedTabViewItemIndex = pane.rawValue
    }
    window?.makeKeyAndOrderFront(nil)
    NSApp.activate(ignoringOtherApps: true)
    if timer == nil && !state.needsMove {
      timer = Timer.scheduledTimer(timeInterval: 0.3, target: self, selector: #selector(tick), userInfo: nil, repeats: true)
      if !sampling && !testing { refresh(test: true) }
    }
  }

  func windowWillClose(_ notification: Notification) {
    if notification.object as? NSWindow === guide {
      guide = nil
    } else {
      timer?.invalidate()
      timer = nil
      guide?.close()
    }
  }

  @objc private func tick() {
    if let guide { followSettings(guide) }
    if !sampling && Date().timeIntervalSince(lastSample) > 2 && window?.isMiniaturized != true {
      // The CLI and MCP probes each launch a process. Keep them current on
      // the Agents tab without launching both on every permission sample.
      refresh(test: agentsVisible && SetupDiagnostics.bundled && Date().timeIntervalSince(lastConnectionTest) > 60)
    }
  }

  func refresh(test: Bool = false, openIfNeeded: Bool = false) {
    guard !testing else { return }
    if sampling {
      if test { testing = true }
      return
    }
    testing = test
    sampling = true
    let previous = state, running = watch.read()
    DispatchQueue.global(qos: .userInitiated).async { [agentsVisible] in
      var next = previous
      SetupDiagnostics.sample(running, into: &next, remember: true)
      if test { SetupDiagnostics.checkConnection(into: &next) }
      next.launchAgent = SetupDiagnostics.agentStatus
      let hello = try? Client.call(["op": "hello"], timeout: 2)
      next.helperConnected = hello?["pid"] as? Int == Int(getpid()) && hello?["protocol"] as? Int == protocolVersion
      let stopped = hello?["armed"] as? Bool == false
      var count: Int?
      if agentsVisible && next.helperConnected && !stopped {
        let reply = try? Client.call(["op": "windows", "on_screen_only": true], timeout: 2)
        count = (reply?["windows"] as? [JSON])?.filter { $0["held_by"] != nil }.count
      }
      DispatchQueue.main.async { [next, count] in
        self.sampling = false
        self.lastSample = Date()
        if test { self.lastConnectionTest = self.lastSample }
        // A toggle or approval can finish while the CLI and MCP probes run.
        var next = next
        next.launchAtLogin = self.settingLogin ? self.state.launchAtLogin : self.loginItem.status
        if self.state != next { self.state = next }
        if self.stopped != stopped { self.stopped = stopped }
        if self.leasedWindowCount != count { self.leasedWindowCount = count }
        if openIfNeeded && !next.ready && self.window == nil {
          let granted = SetupPermission.allCases.allSatisfy { next[$0] == .granted }
          self.present(granted ? .agents : .permissions)
        }
        let pending = self.testing && !test
        self.testing = false
        if pending { self.refresh(test: true) }
      }
    }
  }

  func stopAgents() {
    message = nil
    DispatchQueue.global(qos: .userInitiated).async {
      let result = try? Client.call(["op": "stop"], timeout: 2)
      let stopped = result?["armed"] as? Bool == false
      DispatchQueue.main.async {
        if stopped { self.stopped = true }
        else { self.message = "Couldn’t confirm the stop. Press ⌃⌥⌘. to stop all agents." }
      }
    }
  }

  func openFolder(_ path: String) {
    message = nil
    let folder = URL(fileURLWithPath: path, isDirectory: true)
    do {
      try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
      if !NSWorkspace.shared.open(folder) { message = "Couldn’t open the folder in Finder." }
    } catch { message = error.localizedDescription }
  }

  func installSkill() {
    guard SetupDiagnostics.bundled, !installingSkill else { return }
    installingSkill = true
    skillMessage = nil
    DispatchQueue.global(qos: .userInitiated).async {
      let result = Self.runSkillInstaller()
      DispatchQueue.main.async {
        self.skillMessage = result
        self.installingSkill = false
      }
    }
  }

  private nonisolated static func runSkillInstaller() -> String {
    // The bundled tool, in a named environment: it finds the person's folders by their account, and nothing
    // this process was started with reaches it.
    let process = ChildEnvironment.process(SetupDiagnostics.launcher, ["install-skill"]), output = Pipe()
    process.standardInput = FileHandle.nullDevice
    process.standardOutput = output
    process.standardError = FileHandle.nullDevice
    let failure = "Couldn’t install the skill. Run clara-screen install-skill in Terminal for details."
    do { try process.run() } catch { return failure }
    DispatchQueue.global().asyncAfter(deadline: .now() + 15) {
      if process.isRunning { process.terminate() }
    }
    let data = output.fileHandleForReading.readDataToEndOfFile()
    process.waitUntilExit()
    guard process.terminationStatus == 0,
          let report = try? JSONSerialization.jsonObject(with: data) as? JSON,
          report["ok"] as? Bool == true, let results = report["results"] as? [JSON], !results.isEmpty
    else { return failure }
    if results.contains(where: { $0["status"] as? String == "skipped" }) {
      return "Some targets were skipped. Run clara-screen install-skill --list to review them."
    }
    return "Skill up to date for " + results.compactMap { $0["harness"] as? String }.joined(separator: ", ") + "."
  }

  private func refreshLogin() {
    guard !settingLogin else { return }
    let status = loginItem.status
    if state.launchAtLogin != status { state.launchAtLogin = status }
  }

  func setLogin(_ enabled: Bool) {
    guard !settingLogin else { return }
    message = nil
    settingLogin = true
    DispatchQueue.global(qos: .userInitiated).async { [loginItem] in
      let result = Result { try SetupDiagnostics.setLogin(enabled, loginItem: loginItem) }
      DispatchQueue.main.async {
        self.settingLogin = false
        self.refreshLogin()
        if case .failure(let error) = result {
          self.message = (error as? ScreenError)?.detail ?? error.localizedDescription
        }
      }
    }
  }

  func relaunch() {
    if managedByLaunchd {
      // KeepAlive restarts this job. Never launch a competing copy.
      UserDefaults.standard.set(true, forKey: resumeKey)
    } else if !SetupDiagnostics.openApp(after: getpid()) {
      message = "Couldn’t reopen Clara Screen. Quit from the menu bar and open the app again."
      show()
      return
    }
    NSApp.terminate(nil)
  }

  func openSettings(_ permission: SetupPermission) {
    guide?.close()
    message = nil
    // Register this copy in the privacy list only in response to the person's click.
    switch permission {
    case .screenRecording: _ = CGRequestScreenCaptureAccess()
    case .accessibility:
      _ = AXIsProcessTrustedWithOptions([kAXTrustedCheckOptionPrompt.takeUnretainedValue(): true] as CFDictionary)
    }
    guard NSWorkspace.shared.open(permission.settingsURL) else {
      message = "Open System Settings and choose Privacy & Security, then \(permission.title)."
      return
    }
    let panel = permissionGuidePanel(permission)
    guide = panel
    followSettings(panel)
  }

  func permissionGuidePanel(_ permission: SetupPermission) -> NSPanel {
    let panel = NSPanel(contentRect: .zero, styleMask: [.nonactivatingPanel, .titled, .closable],
                        backing: .buffered, defer: false)
    panel.title = "Clara Screen"
    panel.isReleasedWhenClosed = false
    panel.hidesOnDeactivate = false
    panel.level = .floating
    panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
    panel.delegate = self
    let content = NSHostingController(rootView: PermissionGuide(controller: self, permission: permission))
    content.sizingOptions = [.minSize, .maxSize, .intrinsicContentSize]
    panel.contentViewController = content
    panel.setContentSize(content.view.fittingSize)
    return panel
  }

  /// Adapted from Hex's permission_guide.m. Match the frontmost PID so the
  /// guide also follows localized Settings windows without needing AX first.
  private func followSettings(_ panel: NSPanel) {
    guard let front = NSWorkspace.shared.frontmostApplication, let id = front.bundleIdentifier else { return }
    // Keep the guide in place while Finder reveals the app or macOS authenticates the user.
    if ["com.apple.finder", "com.apple.SecurityAgent", "com.apple.LocalAuthentication.UIAgent",
        "com.apple.CoreAuthUI", "com.apple.authorizationhost"].contains(id) {
      if !panel.isVisible { panel.orderFrontRegardless() }
      return
    }
    guard id == "com.apple.systempreferences" else { panel.orderOut(nil); return }
    guard let primary = NSScreen.screens.first,
          let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [JSON]
    else { return }
    let frames = windows.compactMap { window -> CGRect? in
      guard window[kCGWindowOwnerPID as String] as? pid_t == front.processIdentifier,
            window[kCGWindowLayer as String] as? Int == 0,
            let bounds = window[kCGWindowBounds as String] as? NSDictionary,
            let frame = CGRect(dictionaryRepresentation: bounds), frame.width >= 300, frame.height >= 200
      else { return nil }
      return CGRect(x: frame.minX, y: primary.frame.maxY - frame.maxY, width: frame.width, height: frame.height)
    }
    guard let settings = frames.max(by: { $0.width * $0.height < $1.width * $1.height }) else { return }
    func area(_ screen: NSScreen) -> CGFloat {
      let overlap = settings.intersection(screen.frame)
      return overlap.width * overlap.height
    }
    let screen = NSScreen.screens.max(by: { area($0) < area($1) }) ?? primary
    let origin = GuidePlacement.origin(settings: settings, visible: screen.visibleFrame, size: panel.frame.size)
    if origin != panel.frame.origin { panel.setFrameOrigin(origin) }
    if !panel.isVisible { panel.orderFrontRegardless() }
  }
}
