import CoreGraphics
import Foundation

// The off-Space leg: the fixture moves its OWN window onto a Space its own connection created (a hosted runner has
// one managed desktop and no person to add another), then reports where WindowServer says the window sits.

typealias MainConnection = @convention(c) () -> Int32
typealias SpaceCreate = @convention(c) (Int32, Int32, CFDictionary?) -> UInt64
typealias SpaceDestroy = @convention(c) (Int32, UInt64) -> Void
typealias WindowsSpaces = @convention(c) (Int32, CFArray, CFArray) -> Void
typealias CopySpaces = @convention(c) (Int32, Int32, CFArray) -> Unmanaged<CFArray>?
typealias ActiveSpace = @convention(c) (Int32) -> UInt64

enum OffSpace {
  static var created: UInt64 = 0
  static var original: UInt64 = 0
}

func spacesOf(_ window: UInt32, _ cid: Int32) -> [UInt64]? {
  guard let copy = skySymbol("SLSCopySpacesForWindows", as: CopySpaces.self),
    let list = copy(cid, 7, [NSNumber(value: window)] as CFArray)?.takeRetainedValue() as? [NSNumber]
  else { return nil }
  return list.map { $0.uint64Value }
}

func onScreen(_ window: UInt32) -> Bool {
  let list = (CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]]) ?? []
  return list.contains { ($0[kCGWindowNumber as String] as? NSNumber)?.uint32Value == window }
}

func placementReport(_ window: UInt32, _ cid: Int32, _ extra: [String: Any]) -> [String: Any] {
  let active = skySymbol("SLSGetActiveSpace", as: ActiveSpace.self)?(cid) ?? 0
  return extra.merging([
    "windowSpaces": spacesOf(window, cid) ?? NSNull(), "activeSpace": active, "onScreen": onScreen(window),
    "createdSpace": OffSpace.created,
  ]) { $1 }
}

func moveOffSpace(_ window: UInt32) -> [String: Any] {
  guard let main = skySymbol("SLSMainConnectionID", as: MainConnection.self),
    let create = skySymbol("SLSSpaceCreate", as: SpaceCreate.self),
    let add = skySymbol("SLSAddWindowsToSpaces", as: WindowsSpaces.self),
    let remove = skySymbol("SLSRemoveWindowsFromSpaces", as: WindowsSpaces.self)
  else { return ["moved": false, "why": "space SPI did not resolve"] }
  let cid = main()
  OffSpace.original = skySymbol("SLSGetActiveSpace", as: ActiveSpace.self)?(cid) ?? 0
  OffSpace.created = create(cid, 1, nil)
  guard OffSpace.created != 0 else { return placementReport(window, cid, ["moved": false, "why": "SLSSpaceCreate returned 0"]) }
  let windows = [NSNumber(value: window)] as CFArray
  add(cid, windows, [NSNumber(value: OffSpace.created)] as CFArray)
  remove(cid, windows, [NSNumber(value: OffSpace.original)] as CFArray)
  usleep(300_000)
  return placementReport(window, cid, ["moved": true])
}

func moveBack(_ window: UInt32) -> [String: Any] {
  guard let main = skySymbol("SLSMainConnectionID", as: MainConnection.self),
    let add = skySymbol("SLSAddWindowsToSpaces", as: WindowsSpaces.self),
    let remove = skySymbol("SLSRemoveWindowsFromSpaces", as: WindowsSpaces.self)
  else { return ["moved": false, "why": "space SPI did not resolve"] }
  let cid = main()
  let windows = [NSNumber(value: window)] as CFArray
  add(cid, windows, [NSNumber(value: OffSpace.original)] as CFArray)
  remove(cid, windows, [NSNumber(value: OffSpace.created)] as CFArray)
  skySymbol("SLSSpaceDestroy", as: SpaceDestroy.self)?(cid, OffSpace.created)
  usleep(300_000)
  return placementReport(window, cid, ["moved": true])
}
