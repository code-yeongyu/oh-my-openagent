import AppKit
import ApplicationServices
// minimise <application name>: its first window, through accessibility
let name = CommandLine.arguments[1]
guard let app = NSWorkspace.shared.runningApplications.first(where: { $0.localizedName == name }) else { print("MIN no \(name)"); exit(1) }
let e = AXUIElementCreateApplication(app.processIdentifier)
var v: CFTypeRef?
let r = AXUIElementCopyAttributeValue(e, kAXWindowsAttribute as CFString, &v)
guard let w = (v as? [AXUIElement])?.first else { print("MIN no window", r.rawValue); exit(1) }
print("MIN", name, AXUIElementSetAttributeValue(w, kAXMinimizedAttribute as CFString, kCFBooleanTrue).rawValue)
