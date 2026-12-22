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
      map[String(window)] = ids.map { number($0) ?? 0 }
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

/// Brings the process forward with this window through the window server, as a click on it would.
func frontProcess(_ pid: pid_t, _ window: UInt32) -> [String: Any] {
  typealias SerialOf = @convention(c) (pid_t, UnsafeMutablePointer<UInt64>) -> Int32
  typealias SetFront = @convention(c) (UnsafePointer<UInt64>, UInt32, UInt32) -> Int32
  guard let serialOf = dlsym(defaultHandle, "GetProcessForPID"),
    let setFront = skyLight("_SLPSSetFrontProcessWithOptions")
  else { return ["resolved": false] }
  var serial: UInt64 = 0
  guard unsafeBitCast(serialOf, to: SerialOf.self)(pid, &serial) == 0 else { return ["error": "no serial number"] }
  // userGenerated (0x200)
  return ["status": Int(unsafeBitCast(setFront, to: SetFront.self)(&serial, window, 0x200))]
}

/// Public oracle: whether the window server lists the window as on screen right now.
func onScreen(_ window: UInt32) -> [String: Any] {
  guard let listed = (CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]]) else { return [:] }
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
      result["error"] = "shareable content: \(error.map { String(($0 as NSError).code) } ?? "nil")"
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
        result["captureError"] = captureError.map { String(($0 as NSError).code) } ?? "nil"
      }
      done.signal()
    }
  }
  if done.wait(timeout: .now() + 20) == .timedOut { return ["error": "capture timeout"] }
  return result
}

func windowNumber(_ element: AXUIElement) -> UInt32? {
  typealias GetWindow = @convention(c) (AXUIElement, UnsafeMutablePointer<UInt32>) -> AXError
  guard let symbol = dlsym(defaultHandle, "_AXUIElementGetWindow") else { return nil }
  var id: UInt32 = 0
  return unsafeBitCast(symbol, to: GetWindow.self)(element, &id) == .success ? id : nil
}

func accessibility(_ pid: pid_t, _ window: UInt32, press: Bool) -> [String: Any] {
  guard AXIsProcessTrusted(),
    let windows = axValue(AXUIElementCreateApplication(pid), kAXWindowsAttribute) as? [AXUIElement]
  else { return ["error": "AXWindows unavailable"] }
  let ids = windows.compactMap(windowNumber)
  guard ids.count == windows.count else { return ["error": "unknown window number"] }
  if !press { return ["count": ids.count, "contains": ids.contains(window)] }
  guard let index = ids.firstIndex(of: window) else { return ["found": false] }
  guard let box = firstElement(windows[index], role: kAXCheckBoxRole),
    (axValue(box, kAXTitleAttribute) as? String) == "probe"
  else { return ["error": "checkbox unavailable"] }
  return ["axError": Int(AXUIElementPerformAction(box, kAXPressAction as CFString).rawValue)]
}
