import AppKit
import ScreenCore
import SwiftUI

/// The existing helper owns the menu, window and guide. No second server or
/// launch job, and no setup timers or permission prompts during normal service.
@MainActor
final class SetupController: NSObject, NSApplicationDelegate, NSWindowDelegate, ObservableObject {
  @Published private(set) var state = SetupDiagnostics.initial
  @Published private(set) var testing = false
  @Published private(set) var message: String?
  private let watch: GrantWatch
  private let checkAtLaunch: Bool
  private let explicitSetup: Bool
  private var item: NSStatusItem?
  private var window: NSWindow?
  private var guide: NSPanel?
  private var timer: Timer?
  private var sampling = false
  private var lastSample = Date.distantPast
  private let resumeKey = "ReopenSetupAfterRestart"

  init(watch: GrantWatch, checkAtLaunch: Bool, explicitSetup: Bool) {
    self.watch = watch
    self.checkAtLaunch = checkAtLaunch
    self.explicitSetup = explicitSetup
  }

  func applicationDidFinishLaunching(_ notification: Notification) {
    let status = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
    status.button?.image = NSImage(systemSymbolName: "cursorarrow.rays", accessibilityDescription: "Clara Screen")
    status.button?.toolTip = "Clara Screen"
    let menu = NSMenu()
    menu.addItem(withTitle: "Clara Screen Setup…", action: #selector(show), keyEquivalent: ",").target = self
    if !managedByLaunchd {
      menu.addItem(.separator())
      menu.addItem(withTitle: "Quit Clara Screen", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
    }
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

  func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
    show()
    return false
  }

  private func installMenus() {
    let menu = NSMenu()
    func submenu(_ title: String) -> NSMenu {
      let child = NSMenu(title: title)
      menu.addItem(withTitle: title, action: nil, keyEquivalent: "").submenu = child
      return child
    }
    let app = submenu("Clara Screen")
    if !managedByLaunchd {
      app.addItem(withTitle: "Quit Clara Screen", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
    }
    let edit = submenu("Edit")
    edit.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
    edit.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
    let windows = submenu("Window")
    windows.addItem(withTitle: "Minimize", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
    windows.addItem(withTitle: "Close", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
    NSApp.mainMenu = menu
    NSApp.windowsMenu = windows
  }

  @objc func show() {
    guide?.close()
    if window == nil {
      installMenus()
      let w = NSWindow(contentViewController: NSHostingController(rootView: SetupView(controller: self)))
      w.title = "Clara Screen Setup"
      w.styleMask = [.titled, .closable, .miniaturizable]
      w.isReleasedWhenClosed = false
      w.delegate = self
      w.center()
      window = w
    }
    window?.makeKeyAndOrderFront(nil)
    NSApp.activate(ignoringOtherApps: true)
    if timer == nil && !state.needsMove {
      timer = Timer.scheduledTimer(timeInterval: 0.3, target: self, selector: #selector(tick), userInfo: nil, repeats: true)
      refresh(test: true)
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
      refresh()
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
    DispatchQueue.global(qos: .userInitiated).async {
      var next = previous
      SetupDiagnostics.sample(running, into: &next, remember: true)
      if test { SetupDiagnostics.checkConnection(into: &next) }
      else { next.launchAtLogin = SetupDiagnostics.loginStatus }
      DispatchQueue.main.async { [next] in
        self.sampling = false
        self.lastSample = Date()
        if self.state != next { self.state = next }
        if openIfNeeded && !next.ready && self.window == nil { self.show() }
        let pending = self.testing && !test
        self.testing = false
        if pending { self.refresh(test: true) }
      }
    }
  }

  func setLogin(_ enabled: Bool) {
    message = nil
    do { try SetupDiagnostics.setLogin(enabled) }
    catch { message = (error as? ScreenError)?.detail ?? error.localizedDescription }
    state.launchAtLogin = SetupDiagnostics.loginStatus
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
    let panel = NSPanel(contentRect: .zero, styleMask: [.nonactivatingPanel, .titled, .closable],
                        backing: .buffered, defer: false)
    panel.title = "Clara Screen"
    panel.isReleasedWhenClosed = false
    panel.hidesOnDeactivate = false
    panel.level = .floating
    panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
    panel.delegate = self
    let content = NSHostingController(rootView: PermissionGuide(controller: self, permission: permission))
    panel.contentViewController = content
    panel.setContentSize(content.view.fittingSize)
    guide = panel
    followSettings(panel)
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
