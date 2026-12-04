// swift-tools-version:5.9
import PackageDescription

// A drop-in Swift package for the MIRA iOS shell. MiraKit is a pure-Foundation VM + model;
// MiraApp is the SwiftUI executable that renders any compiled machine.json. The target is
// named MiraApp (not "App") so its module never shadows SwiftUI's App protocol.
let package = Package(
    name: "MiraShell",
    platforms: [
        .iOS(.v16),
        .macOS(.v13),
    ],
    products: [
        .library(name: "MiraKit", targets: ["MiraKit"]),
        .executable(name: "MiraShellApp", targets: ["MiraApp"]),
    ],
    targets: [
        .target(name: "MiraKit", path: "Sources/MiraKit"),
        .executableTarget(name: "MiraApp", dependencies: ["MiraKit"], path: "Sources/App"),
    ]
)
