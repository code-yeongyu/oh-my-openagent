//! The live desk's own pieces on a real macOS, without posting anything.

use super::event::{Authentication, Poster, USER_DATA_FIELD};
use super::Desk;
use crate::capture::os::cf::CfRef;
use crate::guard::GuardView;
use crate::keys::keymap::{COMMAND, SHIFT};
use crate::keys::seam::{FocusRead, KeyDesk, KeyEvent, KeyTarget};

#[link(name = "CoreGraphics", kind = "framework")]
unsafe extern "C" {
    fn CGEventGetFlags(event: CfRef) -> u64;
    fn CGEventGetIntegerValueField(event: CfRef, field: u32) -> i64;
    fn CGEventKeyboardGetUnicodeString(
        event: CfRef,
        capacity: usize,
        length: *mut usize,
        text: *mut u16,
    );
}

/// `kCGKeyboardEventKeycode`.
const KEY_CODE_FIELD: u32 = 9;
const TAG: u64 = u64::MAX - 6;

fn key(code: u16, flags: u64, text: Option<char>) -> KeyEvent {
    KeyEvent {
        code,
        down: true,
        flags,
        text,
        tag: TAG,
    }
}

#[test]
fn a_built_event_carries_its_code_flags_text_and_tag() {
    let poster = Poster::probe().expect("the key posting symbols");
    let chord = poster
        .build(&key(1, COMMAND | SHIFT, None))
        .expect("an event");
    let typed = poster
        .build(&key(0, 0, Some('\u{1f600}')))
        .expect("an event");
    let mut text = [0u16; 4];
    let mut length = 0usize;
    // SAFETY: live events; `text` holds the capacity passed.
    unsafe {
        assert_eq!(CGEventGetIntegerValueField(chord.get(), KEY_CODE_FIELD), 1);
        assert_eq!(CGEventGetFlags(chord.get()), COMMAND | SHIFT);
        let tag = CGEventGetIntegerValueField(chord.get(), USER_DATA_FIELD);
        assert_eq!(tag.cast_unsigned(), TAG);
        assert_eq!(CGEventGetFlags(typed.get()), 0);
        CGEventKeyboardGetUnicodeString(typed.get(), 4, &raw mut length, text.as_mut_ptr());
    }
    assert_eq!(String::from_utf16_lossy(&text[..length]), "\u{1f600}");
}

#[test]
fn a_built_event_takes_an_authentication_message() {
    let poster = Poster::probe().expect("the key posting symbols");
    let event = poster.build(&key(0, 0, Some('a'))).expect("an event");
    let authentication = Authentication::probe().expect("the class, factory and setter");
    let pid = i32::try_from(std::process::id()).expect("a pid");
    assert!(authentication.attach(&event, pid));
}

#[test]
fn the_desk_opens_and_an_unknown_window_reads_as_gone() {
    let mut desk = Desk::open(GuardView::default()).expect("every required symbol resolves");
    let nowhere = KeyTarget {
        pid: std::process::id(),
        window: u32::MAX,
    };
    assert!(!desk.window_exists(nowhere));
    assert_eq!(desk.top_window(nowhere.pid), None);
    // A test process has no window: whatever it answers, it is not a focused one.
    if let FocusRead::Focus(focus) = desk.focus(nowhere.pid) {
        assert_eq!((focus.window, focus.element_window), (None, None));
    }
    assert!(!desk.focus_window(nowhere));
}

#[test]
fn a_wait_without_a_focus_change_ends_at_its_deadline() {
    let mut desk = Desk::open(GuardView::default()).expect("every required symbol resolves");
    let until = desk.now_ms() + 20;
    desk.wait_focus_change(std::process::id(), until);
    assert!(desk.now_ms() >= until);
}
