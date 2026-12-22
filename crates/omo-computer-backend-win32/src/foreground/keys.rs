//! The virtual key of every key name the engine sends.

use omo_computer_core::backend::Refusal;
use omo_computer_core::error::{EngineCode, Reason};

/// `cmd` is absent: the dangerous-chord table tells it from `win`, so pressing the Windows key
/// for it would send a chord that table never saw.
const NAMED: &[(&str, u16)] = &[
    ("backspace", 0x08),
    ("tab", 0x09),
    ("enter", 0x0D),
    ("return", 0x0D),
    ("shift", 0x10),
    ("ctrl", 0x11),
    ("control", 0x11),
    ("alt", 0x12),
    ("opt", 0x12),
    ("option", 0x12),
    ("escape", 0x1B),
    ("esc", 0x1B),
    ("space", 0x20),
    ("pageup", 0x21),
    ("pagedown", 0x22),
    ("end", 0x23),
    ("home", 0x24),
    ("left", 0x25),
    ("up", 0x26),
    ("right", 0x27),
    ("down", 0x28),
    ("insert", 0x2D),
    ("delete", 0x2E),
    ("del", 0x2E),
    ("win", 0x5B),
    ("super", 0x5B),
    ("meta", 0x5B),
];
const F1: u16 = 0x70;

/// # Errors
/// `InvalidKey{unknown_key}`: a character other than A-Z and 0-9 has no layout-independent key.
pub fn virtual_key(name: &str) -> Result<u16, Refusal> {
    let name = name.to_ascii_lowercase();
    if let [key] = name.as_bytes() {
        if key.is_ascii_alphanumeric() {
            return Ok(u16::from(key.to_ascii_uppercase()));
        }
    }
    let function = || {
        let number: u16 = name.strip_prefix('f')?.parse().ok()?;
        (1..=24).contains(&number).then(|| F1 + number - 1)
    };
    NAMED
        .iter()
        .find(|(known, _)| *known == name)
        .map(|(_, key)| *key)
        .or_else(function)
        .ok_or(Refusal::new(EngineCode::InvalidKey, Reason::UnknownKey))
}

/// Keys whose scan code carries the extended prefix; without it they are the number pad's.
#[must_use]
pub const fn is_extended(key: u16) -> bool {
    matches!(key, 0x21..=0x28 | 0x2D | 0x2E | 0x5B)
}
