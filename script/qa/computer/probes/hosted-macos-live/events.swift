import AppKit
import ApplicationServices
import CoreGraphics
import Darwin
import Foundation

func createListenTap(_ callback: CGEventTapCallBack) -> CFMachPort? {
  CGEvent.tapCreate(
    tap: .cgSessionEventTap, place: .headInsertEventTap, options: .listenOnly,
    eventsOfInterest: CGEventMask(1 << CGEventType.keyDown.rawValue), callback: callback, userInfo: nil)
}

let passThrough: CGEventTapCallBack = { _, _, event, _ in Unmanaged.passUnretained(event) }

enum Watch {
  static var keycode: Int64 = 0
  static var events: [[String: Int64]] = []
}

let watchCallback: CGEventTapCallBack = { _, type, event, _ in
  if type == .keyDown && event.getIntegerValueField(.keyboardEventKeycode) == Watch.keycode {
    Watch.events.append([
      "userData": event.getIntegerValueField(.eventSourceUserData),
      "sourcePid": event.getIntegerValueField(.eventSourceUnixProcessID),
      "sourceStateId": event.getIntegerValueField(.eventSourceStateID),
    ])
    if Watch.events.count >= 2 { CFRunLoopStop(CFRunLoopGetMain()) }
  }
  return Unmanaged.passUnretained(event)
}

func skyLightPostToPid() -> (@convention(c) (pid_t, CGEvent) -> Void)? {
  typealias Post = @convention(c) (pid_t, CGEvent) -> Void
  guard let handle = dlopen(skyLightPath, RTLD_NOW), let symbol = dlsym(handle, "SLEventPostToPid") else { return nil }
  return unsafeBitCast(symbol, to: Post.self)
}

/// Non-zero provenance tag on every synthetic event this probe creates; PROBE_EVENT_TAG in
/// hosted-macos-live-questions.ts. Hardware input carries tag 0, so the fixture can tell them apart.
let probeEventTag: Int64 = 7_302_511

/// Top-left screen origin of a window, the reference point production subtracts to stamp its window-local location.
func windowOrigin(_ windowNumber: Int64) -> CGPoint? {
  guard windowNumber > 0,
    let list = CGWindowListCopyWindowInfo([.optionAll], kCGNullWindowID) as? [[String: Any]],
    let record = list.first(where: { ($0[kCGWindowNumber as String] as? NSNumber)?.int64Value == windowNumber }),
    let bounds = record[kCGWindowBounds as String] as? [String: Any],
    let x = (bounds["X"] as? NSNumber)?.doubleValue,
    let y = (bounds["Y"] as? NSNumber)?.doubleValue
  else { return nil }
  return CGPoint(x: x, y: y)
}

/// The shipped background click recipe (#16635): window-stamped fields, window-local location, and the hover-and-tap
/// prologue before the real press and release. The prologue carries tag + 1 so the driver tells it apart from the
/// click; each route posts once through its own entry point.
func postStampedClick(pid: pid_t, windowNumber: Int64, at point: CGPoint, route: String) {
  let skyLight = route == "sl" ? skyLightPostToPid() : nil
  if route == "sl" && skyLight == nil { fail("click: SLEventPostToPid did not resolve", code: 3) }
  guard let origin = windowOrigin(windowNumber) else {
    fail("click: window \(windowNumber) bounds did not resolve", code: 3)
  }
  let local = CGPoint(x: point.x - origin.x, y: point.y - origin.y)
  let group = Int64(Date().timeIntervalSince1970 * 1_000_000) & 0x7fff_ffff
  let atPoint = Stamp(pid: pid, window: windowNumber, local: local, group: group)
  let atTap = Stamp(pid: pid, window: windowNumber, local: CGPoint(x: -1, y: -1), group: group)
  let source = CGEventSource(stateID: .combinedSessionState)
  let send = { (event: CGEvent) in
    if let skyLight { skyLight(pid, event) } else { event.postToPid(pid) }
  }
  let hover = makeMouse(source, .mouseMoved, point, tag: probeEventTag + 1)
  stamp(hover, atPoint, phase: 2, clickState: 0)
  send(hover)
  usleep(15_000)
  for (type, phase) in [(CGEventType.leftMouseDown, Int64(1)), (CGEventType.leftMouseUp, Int64(2))] {
    let tap = makeMouse(source, type, CGPoint(x: -1, y: -1), tag: probeEventTag + 1)
    stamp(tap, atTap, phase: phase, clickState: 1)
    send(tap)
    usleep(1_000)
  }
  usleep(100_000)
  for type in [CGEventType.leftMouseDown, CGEventType.leftMouseUp] {
    let event = makeMouse(source, type, point, tag: probeEventTag)
    stamp(event, atPoint, phase: 3, clickState: 1)
    send(event)
    usleep(1_000)
  }
}

func postMouse(pid: pid_t, windowNumber: Int64, at point: CGPoint, route: String) {
  if route == "hid" {
    postTaggedGlobalClick(at: point, tag: probeEventTag)
    return
  }
  postStampedClick(pid: pid, windowNumber: windowNumber, at: point, route: route)
}

func spawnDisclaimed(_ path: String, _ rest: [String]) -> Never {
  typealias SetDisclaim = @convention(c) (UnsafeMutablePointer<posix_spawnattr_t?>, Int32) -> Int32
  guard let symbol = dlsym(defaultHandle, "responsibility_spawnattrs_setdisclaim") else {
    fail("responsibility_spawnattrs_setdisclaim is not exported", code: 3)
  }
  var attributes: posix_spawnattr_t?
  posix_spawnattr_init(&attributes)
  guard unsafeBitCast(symbol, to: SetDisclaim.self)(&attributes, 1) == 0 else { fail("setdisclaim failed", code: 3) }
  let argv: [UnsafeMutablePointer<CChar>?] = ([path] + rest).map { strdup($0) } + [nil]
  var child: pid_t = 0
  let spawned = posix_spawn(&child, path, nil, &attributes, argv, environ)
  guard spawned == 0 else { fail("posix_spawn failed: \(spawned)", code: 3) }
  var status: Int32 = 0
  waitpid(child, &status, 0)
  exit((status >> 8) & 0xff)
}
