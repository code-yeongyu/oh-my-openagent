// The app the input guard's hosted leg types and clicks into (crates/omo-computer-backend-macos/examples/
// input_guard_live). Prints "ready <x> <y>" once its window has the keyboard, then each key press and click it gets.
// "full-screen" shows it in full screen, "secure" hides its keys from every tap as a password field does.

import AppKit
import Carbon

func say(_ line: String) {
  FileHandle.standardOutput.write(Data((line + "\n").utf8))
}

@main
final class GuardFixture: NSObject, NSApplicationDelegate, NSWindowDelegate {
  let window = NSWindow(
    contentRect: NSRect(x: 240, y: 240, width: 360, height: 240), styleMask: [.titled], backing: .buffered, defer: false)
  let mode = CommandLine.arguments.dropFirst().first
  var isReady = false
  var isFullScreen = false

  func applicationDidFinishLaunching(_ notification: Notification) {
    window.title = "omo guard fixture"
    window.delegate = self
    NSEvent.addLocalMonitorForEvents(matching: [.keyDown, .leftMouseDown]) { event in
      say(event.type == .keyDown ? "key \(event.keyCode)" : "click")
      return nil
    }
    if mode == "full-screen" { window.styleMask.insert(.resizable); window.collectionBehavior = .fullScreenPrimary }
    window.makeKeyAndOrderFront(nil)
    NSApp.activate(ignoringOtherApps: true)
    if mode == "secure" { EnableSecureEventInput() }
    if mode == "full-screen" { window.toggleFullScreen(nil) }
    announce()
  }

  func applicationDidBecomeActive(_ notification: Notification) { announce() }
  func windowDidBecomeKey(_ notification: Notification) { announce() }
  func windowDidEnterFullScreen(_ notification: Notification) {
    isFullScreen = true
    announce()
  }

  func announce() {
    // The style changes when the way there begins; keys pressed before its end get lost.
    guard mode != "full-screen" || isFullScreen else { return }
    guard !isReady, NSApp.isActive, window.isKeyWindow, let screen = NSScreen.screens.first else { return }
    isReady = true
    say("ready \(window.frame.midX) \(screen.frame.height - window.frame.midY)")
  }

  static func main() {
    let app = NSApplication.shared
    app.setActivationPolicy(.regular)
    let fixture = GuardFixture()
    app.delegate = fixture
    withExtendedLifetime(fixture) { app.run() }
  }
}
