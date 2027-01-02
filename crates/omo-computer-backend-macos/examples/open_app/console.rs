//! Whether this login session has the console, is logged in and is unlocked. What is started without
//! it can land on another user's desktop, or on none.

use std::ffi::{c_char, c_void, CStr};

type CfRef = *const c_void;

const UTF8: u32 = 0x0800_0100;

#[link(name = "CoreGraphics", kind = "framework")]
unsafe extern "C" {
    fn CGSessionCopyCurrentDictionary() -> CfRef;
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

/// # Errors
/// Names what the session lacks.
pub fn held() -> Result<(), String> {
    // SAFETY: plain call; +1 dictionary or null.
    let session = unsafe { CGSessionCopyCurrentDictionary() };
    if session.is_null() {
        return Err("this login session is unreadable".into());
    }
    let is_on_console = flag(session, c"kCGSSessionOnConsoleKey") == Some(true);
    let is_logged_in = flag(session, c"kCGSessionLoginDoneKey") == Some(true);
    // The key exists only while the screen is locked.
    let is_unlocked = matches!(
        flag(session, c"CGSSessionScreenIsLocked"),
        None | Some(false)
    );
    // SAFETY: owned here and not read again.
    unsafe { CFRelease(session) };
    if is_on_console && is_logged_in && is_unlocked {
        Ok(())
    } else {
        Err(format!(
            "this login session may not act: console {is_on_console}, logged in {is_logged_in}, \
             unlocked {is_unlocked}"
        ))
    }
}

/// `None` without the key; a value that is no boolean counts as set.
fn flag(session: CfRef, name: &CStr) -> Option<bool> {
    // SAFETY: `session` is a live CFDictionary that owns the value; the key is released after the
    // lookup, and the value's type is checked before it is read.
    unsafe {
        let key = CFStringCreateWithCString(std::ptr::null(), name.as_ptr(), UTF8);
        if key.is_null() {
            return None;
        }
        let value = CFDictionaryGetValue(session, key);
        CFRelease(key);
        (!value.is_null())
            .then(|| CFGetTypeID(value) != CFBooleanGetTypeID() || CFBooleanGetValue(value))
    }
}
