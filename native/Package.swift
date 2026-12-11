// swift-tools-version: 5.10
// Clara Screen: the signed helper that holds Screen Recording and Accessibility for clara-ui's screen control.
// ScreenCore is pure logic behind adapters and is unit tested; clara-screen binds it to AppKit, AX, CGEvent and ScreenCaptureKit.
import PackageDescription

let package = Package(
  name: "clara-screen",
  platforms: [.macOS(.v14)],
  targets: [
    .target(name: "ScreenCore"),
    .executableTarget(name: "clara-screen", dependencies: ["ScreenCore"]),
    // The proof target: logs every event it receives (proof/README.md).
    .executableTarget(name: "clara-screen-test"),
    .testTarget(name: "ScreenCoreTests", dependencies: ["ScreenCore"]),
  ]
)
