//! The 248-byte window server event records that move key focus without raising a window. There is
//! no defocus record: a background application on macOS 26 takes one as input and loses its text.

pub const RECORD_LENGTH: usize = 248;

const LENGTH_AT: usize = 0x04;
const KIND_AT: usize = 0x08;
const LOCATION: std::ops::Range<usize> = 0x20..0x30;
const KEY_WINDOW_FLAG_AT: usize = 0x3a;
const WINDOW_AT: usize = 0x3c;
const FOCUS_AT: usize = 0x8a;

fn record(kind: u8, window: u32) -> [u8; RECORD_LENGTH] {
    let mut record = [0; RECORD_LENGTH];
    record[LENGTH_AT] = 0xf8;
    record[KIND_AT] = kind;
    record[WINDOW_AT..WINDOW_AT + 4].copy_from_slice(&window.to_le_bytes());
    record
}

/// Makes the process that owns `window` active in AppKit.
#[must_use]
pub fn focus(window: u32) -> [u8; RECORD_LENGTH] {
    let mut record = record(0x0d, window);
    record[FOCUS_AT] = 0x01;
    record
}

/// The pair, in posting order, that makes `window` its process's key window.
#[must_use]
pub fn key_window(window: u32) -> [[u8; RECORD_LENGTH]; 2] {
    [0x01, 0x02].map(|kind| {
        let mut record = record(kind, window);
        record[KEY_WINDOW_FLAG_AT] = 0x10;
        record[LOCATION].fill(0xff);
        record
    })
}
