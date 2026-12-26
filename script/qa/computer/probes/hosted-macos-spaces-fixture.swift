import AppKit
import CoreGraphics
import Foundation

@main
struct SpacesProbe {
  @MainActor static func main() {
    let env = ProcessInfo.processInfo.environment
    let major = ProcessInfo.processInfo.operatingSystemVersion.majorVersion
    let isHosted = env["GITHUB_ACTIONS"] == "true" && env["RUNNER_ENVIRONMENT"] == "github-hosted"
      && [15, 26].contains(major) && env["PROBE_IMAGE"] == "macos-\(major)"
    let args = CommandLine.arguments
    guard args.count >= 3 else { fail("missing probe arguments") }
    let isWindowRole = args[1] == "target" || args[1] == "fullscreen"
    // The two window roles only open a window of their own, so a disposable QA desktop may run them too.
    guard isHosted || (isWindowRole && env["OMO_COMPUTER_QA_SESSION"] == "1") else { fail("unsupported runner") }
    if isWindowRole {
      let delegate = SpaceFixture(readyFile: args[2], fullscreen: args[1] == "fullscreen")
      let app = NSApplication.shared
      app.setActivationPolicy(.regular)
      app.delegate = delegate
      withExtendedLifetime(delegate) { app.run() }
      return
    }
    guard let window = UInt32(args[2]), window > 0 else { fail("invalid window") }
    switch args[1] {
    case "placement":
      let windows = args.dropFirst(2).compactMap { UInt32($0) }
      var result = spacesRead(windows)
      result["targetOnScreen"] = onScreen(window)["onScreen"]
      if windows.count == 2 { result["personOnScreen"] = onScreen(windows[1])["onScreen"] }
      emit(result)
    case "hw", "sck":
      guard CGPreflightScreenCaptureAccess() else { emit(["error": "screen capture unavailable"]) }
      emit(args[1] == "hw" ? hwCapture(window) : sckWindowCapture(window))
    case "windows", "press", "activate", "front":
      guard args.count == 4, let pid = pid_t(args[3]), pid > 0 else { fail("invalid fixture") }
      if args[1] == "activate" {
        guard let app = NSRunningApplication(processIdentifier: pid) else { fail("fixture exited") }
        emit(["activated": app.activate(options: [.activateAllWindows])])
      }
      if args[1] == "front" { emit(frontProcess(pid, window)) }
      emit(accessibility(pid, window, press: args[1] == "press"))
    default: fail("unknown probe command")
    }
  }
}

final class SpaceFixture: NSObject, NSApplicationDelegate, NSWindowDelegate {
  let readyFile: String
  let fullscreen: Bool
  var window: NSWindow?
  var toggles = 0

  init(readyFile: String, fullscreen: Bool) {
    self.readyFile = readyFile
    self.fullscreen = fullscreen
  }

  func applicationDidFinishLaunching(_ notification: Notification) {
    let window = NSWindow(contentRect: NSRect(x: 100, y: 100, width: 480, height: 320),
      styleMask: [.titled, .resizable], backing: .buffered, defer: false)
    self.window = window
    window.delegate = self
    if fullscreen {
      window.collectionBehavior = [.fullScreenPrimary]
    } else {
      window.backgroundColor = NSColor(srgbRed: 1, green: 0.5, blue: 0, alpha: 1)
      let box = NSButton(checkboxWithTitle: "probe", target: self, action: #selector(toggled))
      box.frame = NSRect(x: 40, y: 100, width: 200, height: 40)
      window.contentView?.addSubview(box)
      writeCount()
    }
    window.makeKeyAndOrderFront(nil)
    NSApp.activate(ignoringOtherApps: true)
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) {
      if self.fullscreen { window.toggleFullScreen(nil) } else { self.report("ready") }
    }
    DispatchQueue.main.asyncAfter(deadline: .now() + 15) { self.report("timeout") }
  }

  @objc func toggled() {
    toggles += 1
    writeCount()
  }

  private func writeCount() {
    do { try String(toggles).write(toFile: readyFile + ".count", atomically: true, encoding: .utf8) }
    catch { fail("cannot record checkbox count") }
  }

  func windowDidEnterFullScreen(_ notification: Notification) { report("entered") }
  func windowDidFailToEnterFullScreen(_ window: NSWindow) { report("failed") }

  private func report(_ outcome: String) {
    guard !FileManager.default.fileExists(atPath: readyFile), let window else { return }
    let ready: [String: Any] = ["window": window.windowNumber, "outcome": outcome,
      "fullScreen": window.styleMask.contains(.fullScreen)]
    do { try JSONSerialization.data(withJSONObject: ready).write(to: URL(fileURLWithPath: readyFile), options: .atomic) }
    catch { fail("cannot publish window") }
  }
}
