import SwiftUI
import ServiceManagement
import ScreenCore

/// Use the system Settings toolbar even on macOS 14, where a SwiftUI TabView
/// outside a Settings scene would show a segmented control.
final class PreferencesTabs: NSTabViewController {
  enum Pane: Int, CaseIterable {
    case general, permissions, agents, updates

    var title: String {
      switch self {
      case .general: "General"
      case .permissions: "Permissions"
      case .agents: "Agents & MCP"
      case .updates: "Updates"
      }
    }

    var symbol: String {
      switch self {
      case .general: "gearshape"
      case .permissions: "hand.raised"
      case .agents: "terminal"
      case .updates: "arrow.triangle.2.circlepath"
      }
    }

    var height: CGFloat {
      switch self {
      case .general: 390
      case .permissions: 320
      case .agents: 452
      case .updates: 236
      }
    }
  }

  func configure(_ controller: SetupController, initial: Pane) {
    tabStyle = .toolbar
    transitionOptions = []
    for pane in Pane.allCases {
      let host = NSHostingController(rootView: PreferencesView(controller: controller, pane: pane))
      // AppKit propagates the selected controller's title to the window.
      host.title = pane.title
      host.sizingOptions = []
      let item = NSTabViewItem(viewController: host)
      item.identifier = pane.title
      item.label = pane.title
      item.image = NSImage(systemSymbolName: pane.symbol, accessibilityDescription: pane.title)
      addTabViewItem(item)
    }
    selectedTabViewItemIndex = initial.rawValue
  }

  override func tabView(_ tabView: NSTabView, didSelect tabViewItem: NSTabViewItem?) {
    super.tabView(tabView, didSelect: tabViewItem)
    if let window = tabView.window { resize(window) }
  }

  func resize(_ window: NSWindow) {
    guard let pane = Pane(rawValue: selectedTabViewItemIndex) else { return }
    let size = NSSize(width: 600, height: pane.height)
    let top = window.frame.maxY
    window.setContentSize(size)
    window.setFrameTopLeftPoint(NSPoint(x: window.frame.minX, y: top))
  }
}

private var version: String {
  let build = HelperBuild.current
  return "Version \(build.version) (\(build.build))"
}

private struct PreferencesView: View {
  @ObservedObject var controller: SetupController
  let pane: PreferencesTabs.Pane

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 12) {
        switch pane {
        case .general: GeneralPreferences(controller: controller)
        case .permissions: SetupView(controller: controller)
        case .agents: AgentPreferences(controller: controller)
        case .updates: UpdatePreferences(updater: controller.updater)
        }
        if let message = controller.message { Text(message).font(.callout).foregroundStyle(.secondary) }
      }
      .toggleStyle(.switch)
      .frame(maxWidth: .infinity, alignment: .leading)
      .padding(.horizontal, 28).padding(.vertical, 22)
    }
    .scrollBounceBehavior(.basedOnSize)
    .background(Color(nsColor: .windowBackgroundColor))
  }
}

private struct HelperStatus: View {
  @ObservedObject var controller: SetupController

  var body: some View {
    let connected = controller.state.helperConnected
    HStack(spacing: 6) {
      Circle().fill(!connected ? Color.secondary : controller.stopped ? .orange : .green)
        .frame(width: 8, height: 8).accessibilityHidden(true)
      Text(!connected ? "Helper offline" : controller.stopped ? "Stopped" : "Helper connected")
    }.foregroundStyle(.secondary)
  }
}

private func preferenceSwitch(_ label: LocalizedStringKey, isOn: Binding<Bool>) -> some View {
  HStack {
    Text(label).accessibilityHidden(true)
    Spacer()
    Toggle(label, isOn: isOn).labelsHidden()
  }
}

private struct GeneralPreferences: View {
  @ObservedObject var controller: SetupController
  @AppStorage(PreferencesState.cursorVisible) private var cursorVisible = true
  @AppStorage(PreferencesState.cursorLingerSeconds) private var linger = PreferencesState.defaultLinger
  @AppStorage(PreferencesState.windowOutlinesVisible) private var outlines = true
  @AppStorage(PreferencesState.notesVisible) private var notes = true
  @AppStorage(PreferencesState.inRecordings) private var inRecordings = false

  var body: some View {
    VStack(alignment: .leading, spacing: 15) {
      HStack(spacing: 12) {
        Image(nsImage: NSApp.applicationIconImage).resizable().frame(width: 56, height: 56).accessibilityHidden(true)
        VStack(alignment: .leading, spacing: 3) {
          Text("Clara Screen").font(.title2.bold())
          Text(version).foregroundStyle(.secondary)
        }
        Spacer()
        HelperStatus(controller: controller)
      }
      Divider()
      startup
      Divider()
      Text("Agent Cursor & Overlays").font(.headline)
      preferenceSwitch("Show agent cursor and action pill", isOn: $cursorVisible)
      HStack {
        Text("Keep cursor visible between actions").accessibilityHidden(true)
        Spacer()
        Picker("Keep cursor visible between actions", selection: $linger) {
          ForEach(PreferencesState.lingerOptions, id: \.self) { seconds in
            Text(seconds == PreferencesState.defaultLinger ? "15 s (Continuous)" : "\(seconds.formatted()) s").tag(seconds)
          }
        }.labelsHidden().fixedSize()
      }.disabled(!cursorVisible)
      preferenceSwitch("Outline leased windows", isOn: $outlines)
      preferenceSwitch("Show agent notes", isOn: $notes)
      preferenceSwitch("Include notes and agent cursor in recordings", isOn: $inRecordings)
      Text("Press ⌃⌥⌘. (Control-Option-Command-Period) to stop all agents.")
        .font(.callout).foregroundStyle(.secondary)
    }
  }

  @ViewBuilder private var startup: some View {
    let login = controller.state.launchAtLogin
    switch login {
    case .managed, .unavailable:
      HStack {
        Text("Launch at Login")
        Spacer()
        Text(login == .managed ? "Managed by a LaunchAgent" : "Unavailable in this build")
          .foregroundStyle(.secondary)
      }
    default:
      preferenceSwitch("Launch at Login", isOn: Binding(
        get: { login == .enabled || login == .requiresApproval }, set: controller.setLogin
      )).disabled(controller.settingLogin)
      if login == .requiresApproval {
        HStack {
          Text("Allow Clara Screen to launch at login.").foregroundStyle(.secondary)
          Button("Open Login Items…") { SMAppService.openSystemSettingsLoginItems() }
            .buttonStyle(.link)
        }.font(.callout)
      }
    }
  }
}

private struct AgentPreferences: View {
  @ObservedObject var controller: SetupController
  @State private var client = "Claude Code"
  @State private var copied = false
  private var state: OnboardingState { controller.state }

  private var launchAgent: String {
    switch state.launchAgent {
    case .running: "running"
    case .inactive: "inactive"
    case .notInstalled: "not installed"
    }
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      HStack {
        HelperStatus(controller: controller)
        Spacer()
        Button(controller.testing ? "Testing…" : "Test Connection") { controller.refresh(test: true) }
          .disabled(controller.testing)
        Button("Stop All Agents", role: .destructive) { controller.stopAgents() }
          .disabled(!state.helperConnected || controller.stopped)
      }
      HStack {
        Text("CLI \(state.cli.rawValue)   ·   MCP \(state.mcp.rawValue)   ·   LaunchAgent \(launchAgent)")
        Spacer()
        if let count = controller.leasedWindowCount, !controller.stopped {
          Text("Leased windows on screen: \(count)").foregroundStyle(.secondary)
        }
      }.font(.callout)
      if !SetupDiagnostics.bundled {
        Text("This build uses a separate clara-screen CLI on your PATH.")
      } else if state.cli == .unavailable || state.mcp == .unavailable {
        Text("Check the installation and policy file, then test again.")
      }
      Divider()
      snippets
      Divider()
      HStack {
        VStack(alignment: .leading, spacing: 4) {
          Text("Agent Skill").font(.headline)
          Text(controller.skillMessage ?? "Teach agents how to use Clara Screen.")
            .font(.callout).foregroundStyle(.secondary)
        }
        Spacer()
        Button(controller.installingSkill ? "Installing…" : "Install Agent Skill…") {
          if SetupDiagnostics.bundled { controller.installSkill() }
          else { client = "Agent Skill" }
        }.disabled(controller.installingSkill)
      }
      Divider()
      HStack(spacing: 20) {
        Button("Open Policy Folder") { controller.openFolder(NSHomeDirectory() + "/.config/clara-screen") }
        Button("Reveal Logs") { controller.openFolder(supportDir) }
      }.buttonStyle(.link)
    }
  }

  private var snippets: some View {
    let names = ["Claude Code", "Codex", "Cursor", "Generic MCP", "CLI", "Install CLI"]
    let command = state.snippets[client] ?? "clara-screen install-skill"
    return VStack(alignment: .leading, spacing: 10) {
      HStack {
        Picker("Client", selection: $client) {
          ForEach(names.filter { state.snippets[$0] != nil }, id: \.self) { Text($0) }
          if !SetupDiagnostics.bundled { Text("Agent Skill").tag("Agent Skill") }
        }.fixedSize().onChange(of: client) { copied = false }
        Spacer()
        Button(copied ? "Copied" : "Copy") {
          // The main thread never waits for an agent's clipboard operation: press again if one was under way.
          copied = Clipboard.onBoardIfFree {
            NSPasteboard.general.clearContents()
            return NSPasteboard.general.setString(command, forType: .string)
          } ?? false
        }
      }
      Text(client == "Cursor" ? "Merge into ~/.cursor/mcp.json." :
           client == "Generic MCP" ? "Add as a stdio server in your MCP client." :
           client == "Install CLI" ? "Run in Terminal to link the tool in ~/.local/bin." : "Run in Terminal.")
        .font(.callout).foregroundStyle(.secondary)
      Text(verbatim: command).font(.system(.callout, design: .monospaced))
        .textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
        .frame(maxWidth: .infinity, minHeight: 62, alignment: .topLeading)
    }
  }
}

private struct UpdatePreferences: View {
  @ObservedObject var updater: UpdaterController

  private var status: String {
    if let reason = updater.disabledReason { return reason }
    if !updater.canCheckForUpdates { return "Update check in progress…" }
    if let date = updater.lastUpdateCheckDate { return "Last checked \(date.formatted())" }
    return "No update checks yet."
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 16) {
      if updater.configuration == .localSource || updater.configuration == .standalone {
        Text(version).font(.headline)
        VStack(alignment: .leading, spacing: 4) {
          Text(updater.configuration == .localSource ? "Local source build" : "Standalone executable")
          Text(status).foregroundStyle(.secondary)
        }
      } else {
        HStack {
          Text(version).font(.headline)
          Spacer()
          Button("Check for Updates…") { updater.checkForUpdates() }
            .disabled(!updater.canCheckForUpdates)
        }
        Text(status).foregroundStyle(.secondary)
        Divider()
        preferenceSwitch("Automatically check for updates", isOn: $updater.automaticallyChecksForUpdates)
          .disabled(updater.disabledReason != nil)
        preferenceSwitch("Automatically download updates", isOn: $updater.automaticallyDownloadsUpdates)
          .disabled(!updater.allowsAutomaticUpdates)
      }
    }
  }
}
