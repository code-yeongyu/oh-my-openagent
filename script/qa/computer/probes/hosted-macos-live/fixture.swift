import AppKit
import Foundation

func appendLine(_ path: String, _ line: String) {
  if let handle = FileHandle(forWritingAtPath: path) {
    handle.seekToEndOfFile()
    handle.write(Data((line + "\n").utf8))
    handle.closeFile()
  } else {
    FileManager.default.createFile(atPath: path, contents: Data((line + "\n").utf8))
  }
}

/// Records every mouse event the window server delivers to this window, whatever view it is routed to, so a click
/// that reached the app but missed the checkbox is told apart from a click that never arrived.
final class RecordingWindow: NSWindow {
  var eventFile: String?

  override func sendEvent(_ event: NSEvent) {
    if let eventFile, event.type == .leftMouseDown || event.type == .leftMouseUp || event.type == .mouseMoved {
      let onScreen = convertPoint(toScreen: event.locationInWindow)
      let flipped = (NSScreen.screens.first?.frame.height ?? 0) - onScreen.y
      let tag = event.cgEvent?.getIntegerValueField(.eventSourceUserData) ?? 0
      appendLine(
        eventFile,
        "\(event.type.rawValue) \(Int(onScreen.x)) \(Int(flipped)) active=\(NSApp.isActive) key=\(isKeyWindow) wn=\(self.windowNumber) tag=\(tag)")
    }
    super.sendEvent(event)
  }
}

/// A checkbox that acts on the first mouse too: AppKit otherwise swallows a click into an app the system does not
/// consider active, which is indistinguishable from a click the control never received.
final class FirstMouseCheckbox: NSButton {
  override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
}

final class Fixture: NSObject, NSApplicationDelegate {
  let stateFile: String
  let readyFile: String
  let eventFile: String
  var window: NSWindow?
  var checkbox: NSButton?
  var firstMouse: NSButton?
  let originX: Double
  let spaceFile: String?
  var spaceTimer: Timer?
  var lastSpaceOrder = ""

  init(stateFile: String, readyFile: String, eventFile: String, originX: Double = 240, spaceFile: String? = nil) {
    self.stateFile = stateFile
    self.readyFile = readyFile
    self.eventFile = eventFile
    self.originX = originX
    self.spaceFile = spaceFile
  }

  /// Reads the driver's order ("off" or "on") from the space file and answers in "<space file>.done"; only the
  /// fixture's own connection may move its window between Spaces.
  func watchSpaceOrders() {
    guard let spaceFile else { return }
    spaceTimer = Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { [weak self] _ in
      guard let self, let window = self.window,
        let order = try? String(contentsOfFile: spaceFile, encoding: .utf8).trimmingCharacters(in: .whitespacesAndNewlines),
        order != "", order != self.lastSpaceOrder
      else { return }
      self.lastSpaceOrder = order
      let answer = order == "off" ? moveOffSpace(UInt32(window.windowNumber)) : moveBack(UInt32(window.windowNumber))
      let data = try! JSONSerialization.data(withJSONObject: answer, options: [.sortedKeys])
      FileManager.default.createFile(atPath: spaceFile + ".done." + order, contents: data)
    }
  }

  func applicationDidFinishLaunching(_ notification: Notification) {
    let window = RecordingWindow(
      contentRect: NSRect(x: originX, y: 240, width: 360, height: 240), styleMask: [.titled], backing: .buffered,
      defer: false)
    window.eventFile = eventFile
    window.title = "omo probe fixture"
    let view = NSView(frame: NSRect(x: 0, y: 0, width: 360, height: 240))
    view.wantsLayer = true
    view.layer?.backgroundColor = NSColor(srgbRed: 1, green: 0.5, blue: 0, alpha: 1).cgColor
    let checkbox = NSButton(checkboxWithTitle: "probe", target: self, action: #selector(toggled))
    checkbox.sizeToFit()
    checkbox.frame.origin = NSPoint(x: 40, y: 110)
    view.addSubview(checkbox)
    let firstMouse = FirstMouseCheckbox(checkboxWithTitle: "first mouse", target: self, action: #selector(toggledFirstMouse))
    firstMouse.sizeToFit()
    firstMouse.frame.origin = NSPoint(x: 40, y: 50)
    view.addSubview(firstMouse)
    self.firstMouse = firstMouse
    window.contentView = view
    let eventFile = self.eventFile
    NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .leftMouseUp]) { event in
      let tag = event.cgEvent?.getIntegerValueField(.eventSourceUserData) ?? 0
      appendLine(eventFile, "app\(event.type.rawValue) wn=\(event.windowNumber) tag=\(tag)")
      return event
    }
    window.makeKeyAndOrderFront(nil)
    NSApp.activate(ignoringOtherApps: true)
    self.window = window
    self.checkbox = checkbox
    DispatchQueue.main.async {
      self.writeReady()
      self.watchSpaceOrders()
    }
  }

  func writeReady() {
    guard let window, let checkbox, let primary = NSScreen.screens.first else { fail("fixture: no window or screen") }
    let onScreen = window.convertToScreen(checkbox.convert(checkbox.bounds, to: nil))
    var ready: [String: Any] = [
      "pid": Int(getpid()), "windowNumber": window.windowNumber,
      "x": Double(onScreen.midX), "y": Double(primary.frame.height - onScreen.midY),
      "frame": [
        Double(window.frame.minX), Double(primary.frame.height - window.frame.maxY), Double(window.frame.width),
        Double(window.frame.height),
      ],
    ]
    if let firstMouse {
      let box = window.convertToScreen(firstMouse.convert(firstMouse.bounds, to: nil))
      ready["firstMouseX"] = Double(box.midX)
      ready["firstMouseY"] = Double(primary.frame.height - box.midY)
    }
    let data = try! JSONSerialization.data(withJSONObject: ready, options: [.sortedKeys])
    FileManager.default.createFile(atPath: readyFile, contents: data)
  }

  @objc func toggled() {
    appendLine(stateFile, checkbox?.state == .on ? "on" : "off")
  }

  @objc func toggledFirstMouse() {
    appendLine(stateFile, firstMouse?.state == .on ? "first-mouse-on" : "first-mouse-off")
  }
}
