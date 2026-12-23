//! Whether this login session has the console. Input posted without it can reach another user's
//! desktop, so the test asks before every step that posts an event or moves the pointer.

use std::ffi::{c_char, c_void};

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

/// # Panics
/// This login session does not have the console, or does not say.
pub fn assert_held() {
    // SAFETY: the dictionary and the key are owned here and released after the last read of the
    // value, whose type is checked before it is read.
    let is_held = unsafe {
        let session = CGSessionCopyCurrentDictionary();
        assert!(!session.is_null(), "this login session is unreadable");
        let name = c"kCGSSessionOnConsoleKey".as_ptr();
        let key = CFStringCreateWithCString(std::ptr::null(), name, UTF8);
        assert!(!key.is_null(), "the key");
        let value = CFDictionaryGetValue(session, key);
        let is_held = !value.is_null()
            && CFGetTypeID(value) == CFBooleanGetTypeID()
            && CFBooleanGetValue(value);
        CFRelease(key);
        CFRelease(session);
        is_held
    };
    assert!(is_held, "this login session does not have the console");
}
