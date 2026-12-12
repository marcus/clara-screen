import AppKit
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
  private var state: OnboardingState { controller.state }

  var body: some View {
    if state.needsMove {
      VStack(alignment: .leading, spacing: 16) {
        Text(OnboardingState.moveMessage).font(.title2.bold())
        Text("Quit this copy, drag the app to Applications in Finder, then open it there to set up permissions and the CLI.")
        Button("Quit Clara Screen") { NSApp.terminate(nil) }.keyboardShortcut(.defaultAction)
      }.padding(28).frame(width: 460)
    } else {
      permissions
    }
  }

  private var permissions: some View {
    VStack(alignment: .leading, spacing: 18) {
      Text("Privacy & Security").font(.title2.bold())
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
        Button("Back to Permissions") { controller.show() }
      case .restartNeeded:
        Text("Access granted. Relaunch to apply it and end active sessions.")
        Button("Relaunch Clara Screen") { controller.relaunch() }.buttonStyle(.borderedProminent)
      default:
        HStack(spacing: 10) {
          Image(nsImage: NSApp.applicationIconImage).resizable().frame(width: 44, height: 44)
          VStack(alignment: .leading, spacing: 2) {
            Text("Clara Screen.app").font(.headline)
            Text("Drag into the list").font(.callout).foregroundStyle(.secondary)
          }
        }
        .padding(8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(.quaternary, in: RoundedRectangle(cornerRadius: 12))
        .overlay { AppDragSource() }
        .accessibilityElement(children: .combine)
        Text("1. Drag Clara Screen into the list, or turn on its switch.")
        Text("2. Confirm with Touch ID or your password if asked.")
        if controller.state[permission] == .stale {
          Text("Already on? Remove the old entry and add this copy.").font(.callout).foregroundStyle(.secondary)
        }
        Button("Show App in Finder") { NSWorkspace.shared.activateFileViewerSelecting([SetupDiagnostics.bundle]) }
          .buttonStyle(.link)
      }
    }
    .frame(width: 250, alignment: .leading)
    .fixedSize(horizontal: false, vertical: true)
    .padding(16)
  }
}

private struct AppDragSource: NSViewRepresentable {
  func makeNSView(context: Context) -> AppDragView { AppDragView() }
  func updateNSView(_ nsView: AppDragView, context: Context) {}
}

final class AppDragView: NSView, NSDraggingSource {
  override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

  override func resetCursorRects() {
    addCursorRect(bounds, cursor: .openHand)
  }

  // Keep the first press here so the inactive panel delivers the drag to us.
  override func mouseDown(with event: NSEvent) {}

  override func mouseDragged(with event: NSEvent) {
    let item = draggingItem(at: convert(event.locationInWindow, from: nil))
    beginDraggingSession(with: [item], event: event, source: self)
  }

  func draggingItem(at point: NSPoint) -> NSDraggingItem {
    let item = NSDraggingItem(pasteboardWriter: SetupDiagnostics.bundle as NSURL)
    let frame = NSRect(x: point.x - 24, y: point.y - 24, width: 48, height: 48)
    item.setDraggingFrame(frame, contents: NSApp.applicationIconImage)
    return item
  }

  func draggingSession(_ session: NSDraggingSession, sourceOperationMaskFor context: NSDraggingContext) -> NSDragOperation {
    .copy
  }
}
