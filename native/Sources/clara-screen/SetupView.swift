import SwiftUI
import ScreenCore

extension SetupPermission {
  var title: String { self == .accessibility ? "Accessibility" : "Screen Recording" }
  var purpose: String {
    self == .accessibility ? "Read controls, click and type in apps." : "See the contents of windows you share."
  }
  var symbol: String { self == .accessibility ? "accessibility" : "rectangle.dashed.badge.record" }
}

struct SetupView: View {
  @ObservedObject var controller: SetupController
  @State private var agents = false
  @State private var client = "Claude Code"
  @State private var copied: String?
  private var state: OnboardingState { controller.state }
  private var clients: [String] {
    ["Claude Code", "Codex", "Cursor", "Generic MCP", "CLI", "Install CLI"].filter { state.snippets[$0] != nil }
  }

  var body: some View {
    if state.needsMove {
      VStack(alignment: .leading, spacing: 16) {
        Text(OnboardingState.moveMessage).font(.title2.bold())
        Text("Quit this copy, drag the app to Applications in Finder, then open it there to set up permissions and the CLI.")
        Button("Quit Clara Screen") { NSApp.terminate(nil) }.keyboardShortcut(.defaultAction)
      }.padding(28).frame(width: 460)
    } else {
      setup
    }
  }

  private var setup: some View {
    VStack(spacing: 18) {
      Picker("Setup", selection: $agents) {
        Text("Permissions").tag(false)
        Text("Agent / MCP Setup").tag(true)
      }.pickerStyle(.segmented).labelsHidden().fixedSize()
      if agents { connection } else { permissions }
      Spacer(minLength: 0)
      if let message = controller.message { Text(message).foregroundStyle(.secondary) }
      HStack {
        switch state.launchAtLogin {
        case .managed:
          Text("Launch at Login is managed by a LaunchAgent.").font(.callout)
        case .unavailable:
          Text("Clara Screen stays in your menu bar.").font(.callout).foregroundStyle(.secondary)
        default:
          Toggle("Launch at Login", isOn: Binding(
            get: { state.launchAtLogin == .enabled || state.launchAtLogin == .requiresApproval },
            set: controller.setLogin
          )).toggleStyle(.switch)
          if state.launchAtLogin == .requiresApproval { Text("Allow in System Settings › Login Items.").font(.callout) }
        }
        Spacer()
        if agents {
          Button("Done") { NSApp.keyWindow?.performClose(nil) }.keyboardShortcut(.defaultAction)
        } else {
          Button("Agent Setup") { agents = true }.keyboardShortcut(.defaultAction)
        }
      }
    }
    .padding(28).frame(width: 600, height: 560)
  }

  private var permissions: some View {
    VStack(alignment: .leading, spacing: 18) {
      Text("Give Clara Screen access").font(.title.bold())
      Text("Choose what agents can see and control on this Mac.").foregroundStyle(.secondary)
      ForEach(SetupPermission.allCases, id: \.self) { permission in
        Divider()
        HStack(spacing: 14) {
          Image(systemName: permission.symbol).font(.title2).frame(width: 28)
          VStack(alignment: .leading, spacing: 4) {
            Text(permission.title).font(.headline)
            Text(permission.purpose).foregroundStyle(.secondary)
            if state[permission] == .stale {
              Text("Access changed. Remove any old entry and add this copy.").font(.callout)
            }
          }
          Spacer()
          switch state[permission] {
          case .granted: Label("Allowed", systemImage: "checkmark.circle.fill").foregroundStyle(.green)
          case .restartNeeded: Button("Relaunch to Apply") { controller.relaunch() }.buttonStyle(.borderedProminent)
          case .unknown, .missing, .stale:
            Button(state[permission] == .stale ? "Review Access" : "Open Settings") { controller.openSettings(permission) }
              .accessibilityLabel("Open \(permission.title) settings")
          }
        }
      }
      Divider()
      Text(state.automation).font(.callout).foregroundStyle(.secondary)
      if state.screenRecording == .restartNeeded {
        Text("macOS granted access. Relaunching applies it and ends active sessions.").font(.callout)
      } else if state.screenRecording == .unknown || state.accessibility == .unknown {
        Text("Checking permissions…").font(.callout)
      }
    }
  }

  private var connection: some View {
    VStack(alignment: .leading, spacing: 14) {
      Text("Connect an agent").font(.title.bold())
      Picker("Client", selection: $client) {
        ForEach(clients, id: \.self) { Text($0) }
      }.pickerStyle(.segmented).labelsHidden()
        .onChange(of: client) { copied = nil }
      HStack {
        Text(client == "Cursor" ? "Merge into ~/.cursor/mcp.json." :
              client == "Generic MCP" ? "Add as a stdio server in your MCP client." :
              client == "Install CLI" ? "Run in Terminal to link the tool in ~/.local/bin." : "Run in Terminal.")
        Spacer()
        Button(copied == client ? "Copied" : "Copy") {
          NSPasteboard.general.clearContents()
          if NSPasteboard.general.setString(state.snippets[client] ?? "", forType: .string) { copied = client }
        }
      }
      ScrollView {
        Text(verbatim: state.snippets[client] ?? "").font(.system(.callout, design: .monospaced))
          .textSelection(.enabled).frame(maxWidth: .infinity, alignment: .leading)
      }.frame(height: 78)
      Divider()
      HStack {
        Text(state.ready ? "Ready to connect" : "Local connection").font(.headline)
        Spacer()
        Button(controller.testing ? "Testing…" : "Test Connection") { controller.refresh(test: true) }
          .disabled(controller.testing)
      }
      Text("Helper \(state.helperConnected ? "connected" : "offline")  ·  CLI \(state.cli.rawValue)  ·  MCP \(state.mcp.rawValue)")
      Text(state.launchAgent == .running ? "LaunchAgent running" :
           state.launchAgent == .inactive ? "LaunchAgent installed but inactive" : "Menu bar app only. No LaunchAgent installed.")
        .foregroundStyle(.secondary)
      if !SetupDiagnostics.bundled {
        Text("This development build needs a separate clara-screen CLI on your PATH.")
      } else if state.cli == .unavailable || state.mcp == .unavailable {
        Text("Check the app installation and your policy file, then test again.")
      } else if !state.ready && !controller.testing {
        Text("Review Permissions before using desktop tools.")
      }
    }
  }
}

struct PermissionGuide: View {
  @ObservedObject var controller: SetupController
  let permission: SetupPermission

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      Text(permission.title).font(.headline)
      switch controller.state[permission] {
      case .granted:
        Label("Access granted", systemImage: "checkmark.circle.fill").foregroundStyle(.green)
        Button("Back to Setup") { controller.show() }
      case .restartNeeded:
        Text("Access granted. Relaunch to apply it and end active sessions.")
        Button("Relaunch Clara Screen") { controller.relaunch() }.buttonStyle(.borderedProminent)
      default:
        Text("1. Turn on Clara Screen. If it’s missing, click + and choose the app.")
        Text("2. Confirm with Touch ID or your password if asked.")
        Text("Already on? Remove the old entry and add this copy.").font(.callout).foregroundStyle(.secondary)
        Button("Show App in Finder") { NSWorkspace.shared.activateFileViewerSelecting([SetupDiagnostics.bundle]) }
      }
    }
    .frame(width: 250, height: 184, alignment: .topLeading).padding(16)
  }
}
