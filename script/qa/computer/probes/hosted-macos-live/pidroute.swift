import AppKit
import CoreGraphics
import Darwin
import Foundation
import ObjectiveC

// P2 pid-route recipes. Every field number below is a raw event field written through SkyLight's setter, the way the
// shipped backend writes them, so no undocumented number depends on how Swift imports CGEventField.

typealias SetIntegerField = @convention(c) (UnsafeMutableRawPointer, UInt32, Int64) -> Void
typealias SetWindowLocation = @convention(c) (UnsafeMutableRawPointer, CGPoint) -> Void
typealias PostToPid = @convention(c) (pid_t, UnsafeMutableRawPointer) -> Void
typealias SetAuthMessage = @convention(c) (UnsafeMutableRawPointer, UnsafeMutableRawPointer) -> Void
typealias AuthFactory = @convention(c) (AnyClass, Selector, UnsafeMutableRawPointer, Int32, UInt32) -> UnsafeMutableRawPointer?
typealias PostRecord = @convention(c) (UnsafePointer<UInt32>, UnsafePointer<UInt8>) -> Int32
typealias ProcessForPid = @convention(c) (pid_t, UnsafeMutablePointer<UInt32>) -> Int32

let skyLight: UnsafeMutableRawPointer? = dlopen(skyLightPath, RTLD_NOW)

func skySymbol<T>(_ name: String, as _: T.Type) -> T? {
  let found = skyLight.flatMap { dlsym($0, name) } ?? dlsym(defaultHandle, name)
  return found.map { unsafeBitCast($0, to: T.self) }
}

func raw(_ event: CGEvent) -> UnsafeMutableRawPointer { Unmanaged.passUnretained(event).toOpaque() }

func setField(_ event: CGEvent, _ field: UInt32, _ value: Int64) {
  guard let set = skySymbol("SLEventSetIntegerValueField", as: SetIntegerField.self) else {
    fail("pid-post: SLEventSetIntegerValueField did not resolve", code: 3)
  }
  set(raw(event), field, value)
}

/// Attaches an SLSEventAuthenticationMessage built from the event's own record (pointer slot at offset 24, the
/// offset the auth-offsets ledger row measured). Returns what happened so the cell can report it.
func attachAuthentication(_ event: CGEvent, pid: pid_t) -> String {
  guard let setMessage = skySymbol("SLEventSetAuthenticationMessage", as: SetAuthMessage.self) else { return "no-setter" }
  guard let cls = NSClassFromString("SLSEventAuthenticationMessage") else { return "no-class" }
  let selector = NSSelectorFromString("messageWithEventRecord:pid:version:")
  guard let method = class_getClassMethod(cls, selector) else { return "no-factory" }
  let factory = unsafeBitCast(method_getImplementation(method), to: AuthFactory.self)
  guard let record = raw(event).advanced(by: 24).load(as: UnsafeMutableRawPointer?.self) else { return "no-record" }
  guard let message = factory(cls, selector, record, pid, 0) else { return "nil-message" }
  setMessage(raw(event), message)
  return "attached"
}

struct Stamp {
  let pid: pid_t
  let window: Int64
  let local: CGPoint
  let group: Int64
}

func stamp(_ event: CGEvent, _ s: Stamp, phase: Int64, clickState: Int64) {
  for (field, value) in [(0, phase), (1, clickState), (3, 0), (7, 3), (40, Int64(s.pid)), (51, s.window), (58, s.group), (91, s.window), (92, s.window)] {
    setField(event, UInt32(field), value)
  }
  guard let location = skySymbol("CGEventSetWindowLocation", as: SetWindowLocation.self) else {
    fail("pid-post: CGEventSetWindowLocation did not resolve", code: 3)
  }
  location(raw(event), s.local)
}

func makeMouse(_ source: CGEventSource?, _ type: CGEventType, _ point: CGPoint, tag: Int64) -> CGEvent {
  guard let event = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: point, mouseButton: .left)
  else { fail("pid-post: CGEvent creation failed") }
  event.setIntegerValueField(.eventSourceUserData, value: tag)
  return event
}

func postLegacy(pid: pid_t, window: Int64, at point: CGPoint, tag: Int64, skyLightRoute: Bool) -> [String: Any] {
  let post = skySymbol("SLEventPostToPid", as: PostToPid.self)
  if skyLightRoute && post == nil { fail("pid-post: SLEventPostToPid did not resolve", code: 3) }
  for type in [CGEventType.leftMouseDown, .leftMouseUp] {
    let event = makeMouse(nil, type, point, tag: tag)
    event.setIntegerValueField(.mouseEventClickState, value: 1)
    setField(event, 91, window)
    setField(event, 92, window)
    if skyLightRoute, let post { post(pid, raw(event)) } else { event.postToPid(pid) }
    usleep(40_000)
  }
  return [:]
}

/// The shipped background click: a hover and a location-less tap (tagged tag + 1), then the stamped press and
/// release, posted once through SkyLight (or through both entry points for the "dual" recipe).
func postStamped(pid: pid_t, window: Int64, at point: CGPoint, local: CGPoint, tag: Int64, auth: Bool, dual: Bool) -> [String: Any] {
  guard let post = skySymbol("SLEventPostToPid", as: PostToPid.self) else {
    fail("pid-post: SLEventPostToPid did not resolve", code: 3)
  }
  let source = CGEventSource(stateID: .combinedSessionState)
  let group = Int64(Date().timeIntervalSince1970 * 1_000_000) & 0x7fff_ffff
  let s = Stamp(pid: pid, window: window, local: local, group: group)
  let none = Stamp(pid: pid, window: window, local: CGPoint(x: -1, y: -1), group: group)
  var auths: [String] = []
  let send = { (event: CGEvent) in
    if auth { auths.append(attachAuthentication(event, pid: pid)) }
    post(pid, raw(event))
    if dual { event.postToPid(pid) }
  }
  let hover = makeMouse(source, .mouseMoved, point, tag: tag + 1)
  stamp(hover, s, phase: 2, clickState: 0)
  send(hover)
  usleep(15_000)
  for (type, phase) in [(CGEventType.leftMouseDown, Int64(1)), (.leftMouseUp, 2)] {
    let tap = makeMouse(source, type, CGPoint(x: -1, y: -1), tag: tag + 1)
    stamp(tap, none, phase: phase, clickState: 1)
    send(tap)
    usleep(1_000)
  }
  usleep(100_000)
  for type in [CGEventType.leftMouseDown, .leftMouseUp] {
    let event = makeMouse(source, type, point, tag: tag)
    stamp(event, s, phase: 3, clickState: 1)
    send(event)
    usleep(1_000)
  }
  return auth ? ["auth": auths] : [:]
}

func postTaggedGlobalClick(at point: CGPoint, tag: Int64) {
  let source = CGEventSource(stateID: .hidSystemState)
  for type in [CGEventType.mouseMoved, .leftMouseDown, .leftMouseUp] {
    let event = makeMouse(source, type, point, tag: tag)
    if type != .mouseMoved { event.setIntegerValueField(.mouseEventClickState, value: 1) }
    ConsoleInput.post(event, "pointer", down: type == .mouseMoved ? nil : type == .leftMouseDown)
    usleep(type == .mouseMoved ? 150_000 : 80_000)
  }
}

/// Key priming: a focus record and the make-key pair for one window, posted to its process only (the shipped
/// focus_records.rs layout; never a defocus record).
func primeWindow(pid: pid_t, window: UInt32) -> [String: Any] {
  guard let postRecord = skySymbol("SLPSPostEventRecordTo", as: PostRecord.self) else { return ["primed": false, "why": "no SLPSPostEventRecordTo"] }
  typealias WindowOwner = @convention(c) (Int32, UInt32, UnsafeMutablePointer<Int32>) -> Int32
  typealias ConnectionPsn = @convention(c) (Int32, UnsafeMutablePointer<UInt32>) -> Int32
  var psn: [UInt32] = [0, 0]
  var route = "none"
  if let main = skySymbol("SLSMainConnectionID", as: MainConnection.self),
    let owner = skySymbol("SLSGetWindowOwner", as: WindowOwner.self),
    let connectionPsn = skySymbol("SLSGetConnectionPSN", as: ConnectionPsn.self)
  {
    var connection: Int32 = 0
    if owner(main(), window, &connection) == 0, connection != 0, connectionPsn(connection, &psn) == 0 { route = "window-owner" }
  }
  if route == "none", let lookup = skySymbol("GetProcessForPID", as: ProcessForPid.self), lookup(pid, &psn) == 0 {
    route = "GetProcessForPID"
  }
  guard route != "none" else { return ["primed": false, "why": "no psn"] }
  func record(kind: UInt8) -> [UInt8] {
    var bytes = [UInt8](repeating: 0, count: 248)
    bytes[0x04] = 0xf8
    bytes[0x08] = kind
    withUnsafeBytes(of: window.littleEndian) { for (index, byte) in $0.enumerated() { bytes[0x3c + index] = byte } }
    if kind == 0x0d {
      bytes[0x8a] = 0x01
    } else {
      bytes[0x3a] = 0x10
      for index in 0x20..<0x30 { bytes[index] = 0xff }
    }
    return bytes
  }
  var results: [Int32] = []
  for (index, kind) in [UInt8(0x0d), 0x01, 0x02].enumerated() {
    results.append(record(kind: kind).withUnsafeBufferPointer { postRecord(psn, $0.baseAddress!) })
    if index == 0 { usleep(120_000) }
  }
  usleep(120_000)
  return ["primed": results.allSatisfy { $0 == 0 }, "results": results, "psnRoute": route]
}

func pidRouteCommand(_ name: String) -> Bool {
  switch name {
  case "pid-post":
    let pid = pidArgument(2)
    let window = Int64(argument(3)) ?? 0
    let point = CGPoint(x: Double(argument(4)) ?? 0, y: Double(argument(5)) ?? 0)
    let recipe = argument(6)
    let tag = Int64(argument(7)) ?? 0
    let local = CGPoint(x: point.x - (Double(argument(8)) ?? 0), y: point.y - (Double(argument(9)) ?? 0))
    var report: [String: Any] = ["posted": true, "recipe": recipe, "tag": tag, "local": [local.x, local.y]]
    switch recipe {
    case "legacy-cg": report.merge(postLegacy(pid: pid, window: window, at: point, tag: tag, skyLightRoute: false)) { $1 }
    case "legacy-sl": report.merge(postLegacy(pid: pid, window: window, at: point, tag: tag, skyLightRoute: true)) { $1 }
    case "stamped": report.merge(postStamped(pid: pid, window: window, at: point, local: local, tag: tag, auth: false, dual: false)) { $1 }
    case "stamped-auth": report.merge(postStamped(pid: pid, window: window, at: point, local: local, tag: tag, auth: true, dual: false)) { $1 }
    case "stamped-dual": report.merge(postStamped(pid: pid, window: window, at: point, local: local, tag: tag, auth: false, dual: true)) { $1 }
    default: fail("pid-post: unknown recipe \(recipe)")
    }
    emit(report)
  case "hid-tagged":
    postTaggedGlobalClick(at: CGPoint(x: Double(argument(2)) ?? 0, y: Double(argument(3)) ?? 0), tag: Int64(argument(4)) ?? 0)
    emit(["posted": true])
  case "prime":
    emit(primeWindow(pid: pidArgument(2), window: UInt32(argument(3)) ?? 0))
  default:
    return false
  }
}
