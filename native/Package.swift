// swift-tools-version: 5.10
// Clara Screen: the signed helper that holds Screen Recording and Accessibility for local screen control.
// ScreenCore is pure logic behind adapters and is unit tested; clara-screen binds it to AppKit, AX, CGEvent and ScreenCaptureKit.
import PackageDescription

let package = Package(
  name: "clara-screen",
  platforms: [.macOS(.v14)],
  dependencies: [
    .package(url: "https://github.com/sparkle-project/Sparkle", from: "2.10.1"),
  ],
  targets: [
    .target(name: "ScreenCore"),
    // Subtitles and marks drawn for the person. ScreenCore never imports it; only the app does.
    .target(name: "ScreenNotes", dependencies: ["ScreenCore"]),
    .executableTarget(name: "clara-screen", dependencies: [
      "ScreenCore", "ScreenNotes", .product(name: "Sparkle", package: "Sparkle"),
    ]),
    // The proof target: logs every event it receives (proof/README.md).
    .executableTarget(name: "clara-screen-test"),
    .testTarget(name: "ScreenCoreTests", dependencies: ["ScreenCore"]),
    .testTarget(name: "ScreenNotesTests", dependencies: ["ScreenNotes"]),
    .testTarget(name: "SetupTests", dependencies: ["clara-screen"]),
    .testTarget(name: "MacAXTests", dependencies: ["clara-screen"]),
  ]
)
