import AppKit
import ApplicationServices
import CoreGraphics
import Darwin
import Foundation
import ScreenCaptureKit

// Space placement, SkyLight window capture and off-Space accessibility reads for hosted-macos-spaces.ts.
// Every private symbol is resolved at run time; an absent symbol is reported, never assumed.

private func skyLight(_ name: String) -> UnsafeMutableRawPointer? {
  guard let handle = dlopen(skyLightPath, RTLD_NOW) else { return nil }
  return dlsym(handle, name)
}

private func mainConnection() -> Int32? {
  typealias Main = @convention(c) () -> Int32
  return skyLight("SLSMainConnectionID").map { unsafeBitCast($0, to: Main.self)() }
}

private func number(_ value: Any?) -> UInt64? { (value as? NSNumber)?.uint64Value }

func spacesRead(_ windows: [UInt32]) -> [String: Any] {
  typealias Active = @convention(c) (Int32) -> UInt64
  typealias ForWindows = @convention(c) (Int32, Int32, CFArray) -> Unmanaged<CFArray>?
  typealias Managed = @convention(c) (Int32) -> Unmanaged<CFArray>?
  guard let cid = mainConnection() else { return ["resolved": ["connection": false]] }
  let active = skyLight("SLSGetActiveSpace")
  let forWindows = skyLight("SLSCopySpacesForWindows")
  let managed = skyLight("SLSCopyManagedDisplaySpaces")
  var result: [String: Any] = [
    "resolved": ["connection": true, "activeSpace": active != nil, "copySpaces": forWindows != nil, "displaySpaces": managed != nil]
  ]
  if let active { result["active"] = unsafeBitCast(active, to: Active.self)(cid) }
  if let forWindows {
    let call = unsafeBitCast(forWindows, to: ForWindows.self)
    var map: [String: [UInt64]] = [:]
    for window in windows {
      let ids = call(cid, 0x7, [NSNumber(value: window)] as CFArray)?.takeRetainedValue() as? [Any] ?? []
      map[String(window)] = ids.compactMap(number)
    }
    result["windowSpaces"] = map
  }
  if let managed, let displays = unsafeBitCast(managed, to: Managed.self)(cid)?.takeRetainedValue() as? [[String: Any]] {
    result["displays"] = displays.map { display -> [String: Any] in
      let current = display["Current Space"] as? [String: Any]
      let spaces = (display["Spaces"] as? [[String: Any]]) ?? []
      return [
        "current": number(current?["id64"] ?? current?["ManagedSpaceID"]) ?? 0,
        "spaces": spaces.map { ["id": number($0["id64"] ?? $0["ManagedSpaceID"]) ?? 0, "type": number($0["type"]) ?? 0] },
      ]
    }
  }
  return result
}

/// Public oracle: whether the window server lists the window as on screen right now.
func onScreen(_ window: UInt32) -> [String: Any] {
  let listed = (CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]]) ?? []
  let numbers = listed.compactMap { ($0[kCGWindowNumber as String] as? NSNumber)?.uint32Value }
  return ["window": window, "onScreen": numbers.contains(window)]
}

func hwCapture(_ window: UInt32) -> [String: Any] {
  typealias Capture = @convention(c) (Int32, UnsafePointer<UInt32>, Int32, UInt32) -> Unmanaged<CFArray>?
  guard let cid = mainConnection(), let symbol = skyLight("SLSHWCaptureWindowList") else {
    return ["resolved": false]
  }
  var id = window
  // ignoreGlobalClipShape (1 << 11) | nominalResolution (1 << 9)
  let images = unsafeBitCast(symbol, to: Capture.self)(cid, &id, 1, (1 << 11) | (1 << 9))?.takeRetainedValue() as? [CGImage]
  guard let image = images?.first else { return ["resolved": true, "images": images?.count ?? -1] }
  return ["resolved": true, "images": images?.count ?? 0, "stats": pixelStats(image)]
}

func sckWindowCapture(_ window: UInt32) -> [String: Any] {
  _ = NSApplication.shared
  var result: [String: Any] = ["preflight": CGPreflightScreenCaptureAccess()]
  let done = DispatchSemaphore(value: 0)
  SCShareableContent.getExcludingDesktopWindows(false, onScreenWindowsOnly: false) { content, error in
    guard let content else {
      result["error"] = "shareable content: \(error.map { String(describing: $0) } ?? "nil")"
      done.signal()
      return
    }
    guard let found = content.windows.first(where: { $0.windowID == window }) else {
      result["listed"] = false
      done.signal()
      return
    }
    result["listed"] = true
    result["onScreen"] = found.isOnScreen
    let configuration = SCStreamConfiguration()
    configuration.width = max(Int(found.frame.width), 2)
    configuration.height = max(Int(found.frame.height), 2)
    configuration.showsCursor = false
    SCScreenshotManager.captureImage(
      contentFilter: SCContentFilter(desktopIndependentWindow: found), configuration: configuration
    ) { image, captureError in
      if let image { result["stats"] = pixelStats(image) } else {
        result["captureError"] = captureError.map { String(describing: $0) } ?? "nil"
      }
      done.signal()
    }
  }
  if done.wait(timeout: .now() + 20) == .timedOut { result["error"] = "capture timed out after 20 s" }
  return result
}

private func windowNumber(_ element: AXUIElement) -> UInt32? {
  typealias GetWindow = @convention(c) (AXUIElement, UnsafeMutablePointer<UInt32>) -> AXError
  guard let symbol = dlsym(defaultHandle, "_AXUIElementGetWindow") else { return nil }
  var id: UInt32 = 0
  return unsafeBitCast(symbol, to: GetWindow.self)(element, &id) == .success ? id : nil
}

func axWindows(_ pid: pid_t, _ window: UInt32) -> [String: Any] {
  var value: AnyObject?
  let error = AXUIElementCopyAttributeValue(AXUIElementCreateApplication(pid), kAXWindowsAttribute as CFString, &value)
  let windows = (value as? [AXUIElement]) ?? []
  let ids = windows.compactMap(windowNumber)
  return ["axError": Int(error.rawValue), "count": windows.count, "ids": ids, "contains": ids.contains(window)]
}

/// Window element by remote token: pid, 0, 'coco', element id. Bounded scan.
private func tokenWindow(_ pid: pid_t, _ window: UInt32) -> (AXUIElement?, Int) {
  typealias Create = @convention(c) (CFData) -> Unmanaged<AXUIElement>?
  guard let symbol = dlsym(defaultHandle, "_AXUIElementCreateWithRemoteToken") else { return (nil, -1) }
  let create = unsafeBitCast(symbol, to: Create.self)
  for id in UInt64(0)..<2000 {
    var data = Data()
    withUnsafeBytes(of: pid) { data.append(contentsOf: $0) }
    withUnsafeBytes(of: Int32(0)) { data.append(contentsOf: $0) }
    withUnsafeBytes(of: Int32(0x636f_636f)) { data.append(contentsOf: $0) }
    withUnsafeBytes(of: id) { data.append(contentsOf: $0) }
    guard let element = create(data as CFData)?.takeRetainedValue() else { continue }
    if (axValue(element, kAXRoleAttribute) as? String) == kAXWindowRole, windowNumber(element) == window {
      return (element, Int(id) + 1)
    }
  }
  return (nil, 2000)
}

func axPressInWindow(_ pid: pid_t, _ window: UInt32) -> [String: Any] {
  var value: AnyObject?
  AXUIElementCopyAttributeValue(AXUIElementCreateApplication(pid), kAXWindowsAttribute as CFString, &value)
  var lookup = "axwindows"
  var scanned = 0
  var element = ((value as? [AXUIElement]) ?? []).first { windowNumber($0) == window }
  if element == nil {
    (element, scanned) = tokenWindow(pid, window)
    lookup = element == nil ? "none" : "token"
  }
  guard let element else { return ["lookup": lookup, "scanned": scanned] }
  let box = allElements(element, role: kAXCheckBoxRole).first { (axValue($0, kAXTitleAttribute) as? String) == "probe" }
  guard let box else { return ["lookup": lookup, "scanned": scanned, "checkbox": false] }
  let error = AXUIElementPerformAction(box, kAXPressAction as CFString)
  return ["lookup": lookup, "scanned": scanned, "checkbox": true, "axError": Int(error.rawValue)]
}

/// Second activation route for the Space visit: AXFrontmost on the app, then AXRaise on the window.
func axActivate(_ pid: pid_t, _ window: UInt32) -> [String: Any] {
  let app = AXUIElementCreateApplication(pid)
  let front = AXUIElementSetAttributeValue(app, kAXFrontmostAttribute as CFString, kCFBooleanTrue)
  var value: AnyObject?
  AXUIElementCopyAttributeValue(app, kAXWindowsAttribute as CFString, &value)
  let target = ((value as? [AXUIElement]) ?? []).first { windowNumber($0) == window }
  let raise = target.map { Int(AXUIElementPerformAction($0, kAXRaiseAction as CFString).rawValue) } ?? -1
  return ["frontmostError": Int(front.rawValue), "raiseError": raise]
}

/// The person's full-screen window: entering native full screen gives it its own Space and moves the display there.
final class FullScreenFixture: NSObject, NSApplicationDelegate, NSWindowDelegate {
  let readyFile: String
  var window: NSWindow?

  init(readyFile: String) { self.readyFile = readyFile }

  func applicationDidFinishLaunching(_ notification: Notification) {
    let window = NSWindow(
      contentRect: NSRect(x: 80, y: 80, width: 480, height: 320), styleMask: [.titled, .resizable],
      backing: .buffered, defer: false)
    window.title = "omo probe person"
    window.collectionBehavior = [.fullScreenPrimary]
    window.delegate = self
    window.makeKeyAndOrderFront(nil)
    NSApp.activate(ignoringOtherApps: true)
    self.window = window
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { window.toggleFullScreen(nil) }
    DispatchQueue.main.asyncAfter(deadline: .now() + 15) { self.report("timeout") }
  }

  func windowDidEnterFullScreen(_ notification: Notification) { report("entered") }
  func windowDidFailToEnterFullScreen(_ window: NSWindow) { report("failed") }

  private func report(_ outcome: String) {
    guard !FileManager.default.fileExists(atPath: readyFile), let window else { return }
    let ready: [String: Any] = [
      "pid": Int(getpid()), "windowNumber": window.windowNumber, "outcome": outcome,
      "fullScreen": window.styleMask.contains(.fullScreen),
    ]
    let data = try! JSONSerialization.data(withJSONObject: ready, options: [.sortedKeys])
    FileManager.default.createFile(atPath: readyFile, contents: data)
  }
}
