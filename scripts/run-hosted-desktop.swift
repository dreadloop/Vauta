import CoreGraphics
import Foundation

func fail(_ message: String) -> Never {
    FileHandle.standardError.write(Data((message + "\n").utf8))
    exit(1)
}

// This changes only the disposable hosted desktop, never a developer's display.
let environment = ProcessInfo.processInfo.environment
guard environment["GITHUB_ACTIONS"] == "true",
      environment["RUNNER_ENVIRONMENT"] == "github-hosted" else {
    fail("Hosted desktop setup requires a GitHub-hosted Actions runner.")
}
guard environment["VAUTA_E2E_FILTER", default: ""].isEmpty else {
    fail("Hosted desktop verification requires the unfiltered suite.")
}

let display = CGMainDisplayID()
func displaySize() -> CGSize {
    CGDisplayBounds(display).size
}

func enoughRoom() -> Bool {
    let size = displaySize()
    return size.width >= 1440 && size.height >= 900
}

if !enoughRoom() {
    guard let modes = CGDisplayCopyAllDisplayModes(display, nil) as? [CGDisplayMode],
          let mode = modes.filter({ $0.width >= 1440 && $0.height >= 900 })
            .min(by: { $0.width * $0.height < $1.width * $1.height }) else {
        fail("The hosted display has no mode large enough for the desktop journeys.")
    }
    guard CGDisplaySetDisplayMode(display, mode, nil) == .success else {
        fail("Could not enlarge the hosted desktop for the desktop journeys.")
    }
    let deadline = Date().addingTimeInterval(5)
    while !enoughRoom() && Date() < deadline {
        RunLoop.current.run(until: Date().addingTimeInterval(0.1))
    }
}
guard enoughRoom() else {
    let size = displaySize()
    fail("Hosted display remains \(Int(size.width)) by \(Int(size.height)); desktop journeys need at least 1440 by 900.")
}
let size = displaySize()
print("Hosted display size: \(Int(size.width)) by \(Int(size.height))")

// Core Graphics restores the display mode when this process exits. Keep this
// wrapper alive for the entire suite so the temporary mode remains active.
let suite = Process()
suite.executableURL = URL(fileURLWithPath: "/usr/bin/env")
suite.arguments = ["npm", "run", "test:e2e:full"]
suite.standardOutput = FileHandle.standardOutput
suite.standardError = FileHandle.standardError
do {
    try suite.run()
    suite.waitUntilExit()
    exit(suite.terminationReason == .exit ? suite.terminationStatus : 1)
} catch {
    fail("Could not start the hosted desktop suite.")
}
