import AppKit
import ApplicationServices

@_silgen_name("CGSMainConnectionID") func CGSMainConnectionID() -> Int32
@_silgen_name("CGSCopySpacesForWindows") func CGSCopySpacesForWindows(_ c: Int32, _ mask: Int32, _ ids: CFArray) -> Unmanaged<CFArray>?
@_silgen_name("_AXUIElementGetWindow") func axWindowID(_ e: AXUIElement, _ out: UnsafeMutablePointer<UInt32>) -> AXError

func attribute(_ e: AXUIElement, _ name: String) -> CFTypeRef? {
  var v: CFTypeRef?
  return AXUIElementCopyAttributeValue(e, name as CFString, &v) == .success ? v : nil
}
let label = CommandLine.arguments.dropFirst().first ?? "?"
let list = CGWindowListCopyWindowInfo([.optionAll], kCGNullWindowID) as? [[String: Any]] ?? []
var ax: [Int32: [UInt32: String]] = [:]
for w in list where (w["kCGWindowLayer"] as? Int) == 0 {
  let b = w["kCGWindowBounds"] as? [String: Double] ?? [:]
  let pid = Int32(w["kCGWindowOwnerPID"] as? Int ?? 0), id = UInt32(w["kCGWindowNumber"] as? Int ?? 0)
  guard (b["Width"] ?? 0) > 0, (b["Height"] ?? 0) > 0 else { continue }
  if ax[pid] == nil {
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, 1)
    var known: [UInt32: String] = [:]
    for e in attribute(app, kAXWindowsAttribute) as? [AXUIElement] ?? [] {
      var n: UInt32 = 0
      _ = axWindowID(e, &n)
      known[n] = "\(attribute(e, kAXSubroleAttribute) as? String ?? "-")\((attribute(e, kAXMinimizedAttribute) as? Bool ?? false) ? ",minimized" : "")"
    }
    ax[pid] = known
  }
  let spaces = CGSCopySpacesForWindows(CGSMainConnectionID(), 7, [NSNumber(value: id)] as CFArray)?.takeRetainedValue() as? [Int] ?? []
  let hidden = NSRunningApplication(processIdentifier: pid)?.isHidden ?? false
  let policy = NSRunningApplication(processIdentifier: pid)?.activationPolicy.rawValue ?? -1
  print("WIN", label, "app=\(w["kCGWindowOwnerName"] as? String ?? "")", "id=\(id)", "name=\(w["kCGWindowName"] as? String ?? "nil")", "x=\(Int(b["X"] ?? 0)) y=\(Int(b["Y"] ?? 0)) w=\(Int(b["Width"] ?? 0)) h=\(Int(b["Height"] ?? 0))", "on=\(w["kCGWindowIsOnscreen"] as? Bool ?? false)", "alpha=\(w["kCGWindowAlpha"] as? Double ?? -1)", "store=\(w["kCGWindowStoreType"] as? Int ?? -1)", "sharing=\(w["kCGWindowSharingState"] as? Int ?? -1)", "mem=\(w["kCGWindowMemoryUsage"] as? Int ?? -1)", "spaces=\(spaces)", "hidden=\(hidden)", "policy=\(policy)", "ax=\(ax[pid]?[id] ?? "none")/\(ax[pid]?.count ?? 0)", separator: " | ")
}
