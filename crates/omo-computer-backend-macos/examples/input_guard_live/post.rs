//! The second process: one key or click with a source tag, at the HID tap as hardware input comes.

use std::ffi::{c_char, c_void};
use std::process::Command;

type CfRef = *const c_void;

const HID_TAP: u32 = 0;
const SOURCE_USER_DATA: u32 = 42;
const IS_REPEAT: u32 = 8;
const HID_STATE: i32 = 1;
pub const LEFT_DOWN: u32 = 1;
pub const KEY_DOWN: u32 = 10;
const UTF8: u32 = 0x0800_0100;

#[repr(C)]
#[derive(Clone, Copy)]
struct CgPoint {
    x: f64,
    y: f64,
}

#[link(name = "CoreGraphics", kind = "framework")]
unsafe extern "C" {
    fn CGSessionCopyCurrentDictionary() -> CfRef;
    fn CGEventCreateKeyboardEvent(source: CfRef, keycode: u16, down: bool) -> CfRef;
    fn CGEventCreateMouseEvent(source: CfRef, kind: u32, at: CgPoint, button: u32) -> CfRef;
    fn CGEventSetFlags(event: CfRef, flags: u64);
    fn CGEventSetIntegerValueField(event: CfRef, field: u32, value: i64);
    fn CGEventPost(tap: u32, event: CfRef);
    fn CGEventSourceSecondsSinceLastEventType(state: i32, event_type: u32) -> f64;
    fn CGEventSourceKeyState(state: i32, keycode: u16) -> bool;
}

unsafe extern "C" {
    fn clock_gettime_nsec_np(clock: libc::clockid_t) -> u64;
}

#[link(name = "CoreFoundation", kind = "framework")]
unsafe extern "C" {
    fn CFStringCreateWithCString(allocator: CfRef, text: *const c_char, encoding: u32) -> CfRef;
    fn CFDictionaryGetValue(dictionary: CfRef, key: CfRef) -> CfRef;
    fn CFGetTypeID(value: CfRef) -> usize;
    fn CFBooleanGetTypeID() -> usize;
    fn CFBooleanGetValue(value: CfRef) -> bool;
    fn CFRelease(value: CfRef);
}

/// Nanoseconds on a clock every process of this machine shares.
pub fn now_ns() -> u64 {
    // SAFETY: takes a clock id only.
    unsafe { clock_gettime_nsec_np(libc::CLOCK_UPTIME_RAW) }
}

/// Whether this login session has the console, from the window server's own record of it.
fn is_on_console() -> Result<bool, String> {
    // SAFETY: the dictionary and the key are owned here and released after the last read of the
    // value, whose type is checked before it is read.
    unsafe {
        let session = CGSessionCopyCurrentDictionary();
        if session.is_null() {
            return Err("this login session is unreadable".into());
        }
        let key =
            CFStringCreateWithCString(std::ptr::null(), c"kCGSSessionOnConsoleKey".as_ptr(), UTF8);
        let value = if key.is_null() {
            std::ptr::null()
        } else {
            CFDictionaryGetValue(session, key)
        };
        let answer = if value.is_null() || CFGetTypeID(value) != CFBooleanGetTypeID() {
            Err("the on-console flag is unreadable".into())
        } else {
            Ok(CFBooleanGetValue(value))
        };
        if !key.is_null() {
            CFRelease(key);
        }
        CFRelease(session);
        answer
    }
}

/// Posts `event` with `tag` when this session has the console; releases it either way.
fn send(event: CfRef, tag: i64) -> Result<u64, String> {
    if event.is_null() {
        return Err("no event".into());
    }
    let may_post = is_on_console().and_then(|on_console| {
        on_console
            .then_some(())
            .ok_or_else(|| "this login session does not have the console".to_owned())
    });
    let mut posted = 0;
    // SAFETY: a +1 event, released once.
    unsafe {
        if may_post.is_ok() {
            CGEventSetIntegerValueField(event, SOURCE_USER_DATA, tag);
            posted = now_ns();
            CGEventPost(HID_TAP, event);
        }
        CFRelease(event);
    }
    may_post.map(|()| posted)
}

fn number<T: std::str::FromStr>(text: &str) -> Result<T, String> {
    text.parse().map_err(|_| format!("not a number: {text}"))
}

/// Posts one key stroke from this very process, with `flags` down.
pub fn stroke(keycode: u16, tag: i64, flags: u64) -> Result<(), String> {
    timed_stroke(keycode, tag, flags).map(drop)
}

fn timed_stroke(keycode: u16, tag: i64, flags: u64) -> Result<u64, String> {
    let mut began = 0;
    for down in [true, false] {
        // SAFETY: the default source; the flags are set on a live event and `send` takes the +1.
        let event = unsafe {
            let event = CGEventCreateKeyboardEvent(std::ptr::null(), keycode, down);
            if !event.is_null() {
                CGEventSetFlags(event, flags);
            }
            event
        };
        let at = send(event, tag)?;
        if down {
            began = at;
        }
    }
    Ok(began)
}

/// Posts one event of a key that is held from this very process: its press, a repeat of it or its release.
pub fn hold(keycode: u16, down: bool, is_repeat: bool) -> Result<(), String> {
    // SAFETY: the default source; the field is set on a live event and `send` takes the +1.
    let event = unsafe {
        let event = CGEventCreateKeyboardEvent(std::ptr::null(), keycode, down);
        if !event.is_null() {
            CGEventSetIntegerValueField(event, IS_REPEAT, i64::from(is_repeat));
        }
        event
    };
    send(event, 0).map(drop)
}

/// Posts one left click from this very process.
pub fn click_here((x, y): (f64, f64)) -> Result<(), String> {
    for kind in [1, 2] {
        // SAFETY: as above.
        let event = unsafe { CGEventCreateMouseEvent(std::ptr::null(), kind, CgPoint { x, y }, 0) };
        send(event, 0)?;
    }
    Ok(())
}

/// How long ago macOS last counted a hardware event of this type, in milliseconds.
pub fn hardware_age_ms(event_type: u32) -> f64 {
    // SAFETY: a plain read of the hardware event state.
    unsafe { CGEventSourceSecondsSinceLastEventType(HID_STATE, event_type) * 1_000.0 }
}

pub fn is_held_down(keycode: u16) -> bool {
    // SAFETY: as above.
    unsafe { CGEventSourceKeyState(HID_STATE, keycode) }
}

/// Posts one stroke, down and up, and prints when it began.
pub fn serve(what: &[&str]) -> Result<(), String> {
    let began = match what {
        ["key", keycode, tag, flags] => {
            timed_stroke(number(keycode)?, number(tag)?, number(flags)?)?
        }
        ["click", x, y] => {
            let at = now_ns();
            click_here((number(x)?, number(y)?))?;
            at
        }
        _ => return Err("usage: post key <keycode> <tag> <flags> | post click <x> <y>".into()),
    };
    println!("{began}");
    Ok(())
}

/// Runs a posting process to its end; when its stroke began.
fn post(what: &[&str]) -> Result<u64, String> {
    let me = std::env::current_exe().map_err(|error| error.to_string())?;
    let done = Command::new(me)
        .arg("post")
        .args(what)
        .output()
        .map_err(|error| error.to_string())?;
    if !done.status.success() {
        return Err(format!(
            "nothing posted: {}",
            String::from_utf8_lossy(&done.stderr).trim()
        ));
    }
    number(String::from_utf8_lossy(&done.stdout).trim())
}

pub fn key(keycode: u16, tag: i64) -> Result<u64, String> {
    key_with(keycode, tag, 0)
}

pub fn key_with(keycode: u16, tag: i64, flags: u64) -> Result<u64, String> {
    post(&[
        "key",
        &keycode.to_string(),
        &tag.to_string(),
        &flags.to_string(),
    ])
}

pub fn click((x, y): (f64, f64)) -> Result<u64, String> {
    post(&["click", &x.to_string(), &y.to_string()])
}
