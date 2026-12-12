// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "MdcSessionCore",
    platforms: [.macOS(.v13), .iOS(.v16)],
    products: [.library(name: "MdcSessionCore", targets: ["MdcSessionCore"]),
               .executable(name: "mdc-session-core-smoke", targets: ["MdcSessionCoreSmoke"])],
    targets: [
        .target(name: "MdcSessionCore", linkerSettings: [.linkedLibrary("sqlite3")]),
        .executableTarget(name: "MdcSessionCoreSmoke", dependencies: ["MdcSessionCore"]),
        .testTarget(name: "MdcSessionCoreTests", dependencies: ["MdcSessionCore"])
    ]
)
