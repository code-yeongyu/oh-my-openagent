// The one place a macOS QA helper posts HID-level input. Such input is not tied to the poster's login session: it may
// reach whichever session holds the console. Compiled into the sentinel's helpers and the hosted live probe; each of
// them supplies `emit(_ fields: [String: Any])`. script/qa/computer/sentinel/console.ts names the cause of a refusal.

import CoreGraphics
import Foundation

struct ConsoleState {
  let readable: Bool
  let onConsole: Bool
  let loginDone: Bool
  let screenLocked: Bool

  static func current() -> ConsoleState {
    guard let session = CGSessionCopyCurrentDictionary() as? [String: Any] else {
      return ConsoleState(readable: false, onConsole: false, loginDone: false, screenLocked: false)
    }
    // Only this session's own dictionary says whether it holds the console. The owner of /dev/console and the latest
    // login do not: a screen-sharing login can open a separate session while another user keeps the console.
    // The lock key exists only while the screen is locked; the other two must be present and true.
    let lock = session["CGSSessionScreenIsLocked"]
    return ConsoleState(
      readable: true,
      onConsole: session["kCGSSessionOnConsoleKey"] as? Bool ?? false,
      loginDone: session[kCGSessionLoginDoneKey] as? Bool ?? false,
      screenLocked: lock != nil && lock as? Bool != false)
  }

  var mayPost: Bool { readable && onConsole && loginDone && !screenLocked }

  var fields: [String: Any] {
    ["readable": readable, "onConsole": onConsole, "loginDone": loginDone, "screenLocked": screenLocked]
  }
}

/// Main thread only. The first refusal is reported once and holds for the rest of the process, even if the session
/// gets the console back.
enum ConsoleInput {
  private static var lost = false

  static func allowed(_ input: String) -> Bool {
    if lost { return false }
    let state = ConsoleState.current()
    if state.mayPost { return true }
    lost = true
    emit(["kind": "console_lost", "input": input, "console": state.fields])
    return false
  }

  @discardableResult
  static func post(_ event: CGEvent?, _ input: String) -> Bool {
    guard allowed(input) else { return false }
    event?.post(tap: .cghidEventTap)
    return true
  }

  @discardableResult
  static func warp(to point: CGPoint) -> Bool {
    guard allowed("pointer") else { return false }
    CGWarpMouseCursorPosition(point)
    return true
  }
}
