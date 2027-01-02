// The windows of the entry rows. "target" is the agent's application with two windows, "user" and "full-screen" the
// user's with one. Lines hold kind, window, wall ms, event uptime ms, source pid and a test-letter flag.
//
// usage: qa-windows <target|user|full-screen> <file it writes once it is ready> <file for the events> [display index | watch]
// xcrun swiftc -parse-as-library -o qa-windows windows.swift

import AppKit
import Darwin

@main
final class QaWindows: NSObject, NSApplicationDelegate, NSWindowDelegate {
  let role = CommandLine.arguments[1]
  let ready = CommandLine.arguments[2]
  let log = CommandLine.arguments[3]
  let option = CommandLine.arguments.dropFirst(4).first
  var windows: [NSWindow] = []
  var isReady = false
  /// The change is over. The style mask says full screen from its start on, with macOS's own windows for it on screen.
  var isFullScreen = false
  var events: FileHandle?
  var signals: [DispatchSourceSignal] = []

  func window(_ title: String, _ x: CGFloat, _ y: CGFloat) -> NSWindow {
    var rect = NSRect(x: x, y: y, width: 380, height: 260)
    if let value = option, let index = Int(value) {
      guard NSScreen.screens.indices.contains(index) else { exit(2) }
      let frame = NSScreen.screens[index].visibleFrame
      rect.origin = NSPoint(x: frame.midX - 190, y: frame.midY - 130)
      if title == "CLICK HERE" { rect.origin.x = frame.minX + 10 }
    }
    let window = NSWindow(
      contentRect: rect, styleMask: [.titled, .resizable, .miniaturizable], backing: .buffered, defer: false)
    window.title = title
    window.delegate = self
    window.acceptsMouseMovedEvents = option == "watch"
    window.isReleasedWhenClosed = false
    window.contentView = NSTextView(frame: NSRect(x: 0, y: 0, width: 380, height: 260))
    window.makeKeyAndOrderFront(nil)
    windows.append(window)
    return window
  }

  func record(_ event: NSEvent, outside: Bool) {
    let kind: String
    switch event.type {
    case .keyDown: kind = "key"
    case .keyUp: kind = "keyUp"
    case .leftMouseDown: kind = "click"
    case .leftMouseUp: kind = "clickUp"
    case .scrollWheel: kind = "scroll"
    default: kind = "move"
    }
    let pid = event.cgEvent?.getIntegerValueField(.eventSourceUnixProcessID) ?? -1
    let letter = option != "watch" && event.type == .keyDown && event.characters == "a" ? 1 : 0
    let line = "\(kind) \(outside ? 0 : event.windowNumber) \(Date().timeIntervalSince1970 * 1000) \(event.timestamp * 1000) \(pid) \(letter)\n"
    events?.write(Data(line.utf8))
  }

  /// Row 15: SIGUSR1 minimises the first window and brings it back, SIGUSR2 hides and shows the application.
  func on(_ number: Int32, _ work: @escaping () -> Void) {
    Darwin.signal(number, SIG_IGN)
    let source = DispatchSource.makeSignalSource(signal: number, queue: .main)
    source.setEventHandler(handler: work)
    source.resume()
    signals.append(source)
  }

  func say(_ kind: String) {
    let id = windows.first?.windowNumber ?? 0
    let now = Date().timeIntervalSince1970 * 1000
    let line = "\(kind) \(id) \(now) \(ProcessInfo.processInfo.systemUptime * 1000) \(getpid()) 0\n"
    events?.write(Data(line.utf8))
  }

  func windowDidMiniaturize(_ notification: Notification) { say("minimised") }
  func windowDidDeminiaturize(_ notification: Notification) { say("restored") }
  func applicationDidHide(_ notification: Notification) { say("hidden") }
  func applicationDidUnhide(_ notification: Notification) { say("shown") }

  func applicationDidFinishLaunching(_ notification: Notification) {
    let fd = Darwin.open(log, O_WRONLY | O_APPEND | O_CREAT, 0o600)
    guard fd >= 0 else { exit(3) }
    events = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
    var mask: NSEvent.EventTypeMask = [.keyDown, .leftMouseDown, .scrollWheel]
    if option == "watch" {
      mask.formUnion([.keyUp, .leftMouseUp, .mouseMoved])
      if role == "user" {
        guard NSEvent.addGlobalMonitorForEvents(matching: mask, handler: { [self] event in
          record(event, outside: true)
        }) != nil else { exit(4) }
      }
    }
    NSEvent.addLocalMonitorForEvents(matching: mask) { [self] event in
      record(event, outside: false)
      return event
    }
    if role == "target" {
      _ = window("CLICK HERE", 560, 420)
      _ = window("TARGET", 120, 420)
      windows.reverse()
    } else {
      let own = window("USER", 340, 100)
      own.collectionBehavior = .fullScreenPrimary
      if role == "full-screen" { own.toggleFullScreen(nil) }
    }
    on(SIGUSR1) { [self] in
      if windows[0].isMiniaturized { windows[0].deminiaturize(nil) } else { windows[0].miniaturize(nil) }
    }
    on(SIGUSR2) { if NSApp.isHidden { NSApp.unhide(nil) } else { NSApp.hide(nil) } }
    NSApp.activate(ignoringOtherApps: true)
    announce()
  }

  func applicationDidBecomeActive(_ notification: Notification) { announce() }
  func windowDidBecomeKey(_ notification: Notification) { announce() }
  func windowDidEnterFullScreen(_ notification: Notification) {
    isFullScreen = true
    announce()
  }

  func announce() {
    guard !isReady, NSApp.isActive, let screen = NSScreen.screens.first, !windows.isEmpty else { return }
    guard role != "full-screen" || isFullScreen else { return }
    guard role != "target" || windows.count == 2 else { return }
    isReady = true
    let list = windows.map { window -> [String: Any] in
      let display = window.screen?.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber
      let index = window.screen.flatMap { NSScreen.screens.firstIndex(of: $0) }
      return ["display": display?.intValue ?? 0, "index": index ?? -1,
              "title": window.title, "id": String(window.windowNumber),
              "x": window.frame.midX, "y": screen.frame.height - window.frame.midY]
    }
    let record: [String: Any] = ["pid": Int(ProcessInfo.processInfo.processIdentifier), "windows": list]
    guard let data = try? JSONSerialization.data(withJSONObject: record) else { exit(3) }
    guard (try? data.write(to: URL(fileURLWithPath: ready), options: .atomic)) != nil else { exit(4) }
  }

  static func main() {
    let app = NSApplication.shared
    app.setActivationPolicy(.regular)
    let delegate = QaWindows()
    app.delegate = delegate
    withExtendedLifetime(delegate) { app.run() }
  }
}
