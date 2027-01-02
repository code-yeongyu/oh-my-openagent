//! The event tap calls, declared once.

use std::ffi::c_void;

use crate::capture::os::cf::CfRef;

/// `kCGSessionEventTap`: before any app of this login session sees the event.
pub const SESSION_TAP: u32 = 1;
/// `kCGHeadInsertEventTap`
pub const HEAD_INSERT: u32 = 0;
/// `kCGEventTapOptionDefault`: the callback's answer decides whether the event goes on.
pub const WITHHOLDING: u32 = 0;
/// `kCGEventTapOptionListenOnly`: macOS ignores the callback's answer and no input waits for it.
pub const LISTENING: u32 = 1;

pub const MOUSE_BUTTON: u32 = 3;
pub const KEY_REPEATS: u32 = 8;
pub const KEYCODE: u32 = 9;
/// `kCGEventSourceUnixProcessID`: the process that posted the event, 0 for hardware.
pub const SOURCE_PID: u32 = 41;
pub const SOURCE_USER_DATA: u32 = 42;

pub type TapCallback = extern "C" fn(*mut c_void, u32, CfRef, *mut c_void) -> CfRef;

#[link(name = "ApplicationServices", kind = "framework")]
unsafe extern "C" {
    pub fn AXIsProcessTrusted() -> u8;
}

#[link(name = "Carbon", kind = "framework")]
unsafe extern "C" {
    pub fn IsSecureEventInputEnabled() -> u8;
}

#[link(name = "CoreGraphics", kind = "framework")]
unsafe extern "C" {
    pub fn CGEventTapCreate(
        tap: u32,
        place: u32,
        options: u32,
        events: u64,
        callback: TapCallback,
        user_info: *mut c_void,
    ) -> CfRef;
    pub fn CGEventTapEnable(port: CfRef, enable: bool);
    pub fn CGEventTapIsEnabled(port: CfRef) -> bool;
    pub fn CGEventGetIntegerValueField(event: CfRef, field: u32) -> i64;
    pub fn CGEventGetFlags(event: CfRef) -> u64;
    pub fn CGEventGetTimestamp(event: CfRef) -> u64;
}

#[link(name = "CoreFoundation", kind = "framework")]
unsafe extern "C" {
    pub fn CFMachPortCreateRunLoopSource(allocator: CfRef, port: CfRef, order: isize) -> CfRef;
    pub fn CFMachPortInvalidate(port: CfRef);
    pub fn CFMachPortIsValid(port: CfRef) -> bool;
    pub fn CFRunLoopStop(run_loop: CfRef);
}
