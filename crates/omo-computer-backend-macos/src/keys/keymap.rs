//! Key names to macOS virtual key codes (`HIToolbox/Events.h`, the ANSI layout).

use omo_computer_core::backend::Refusal;
use omo_computer_core::error::{EngineCode, Reason};

/// `CGEventFlags` of each modifier.
pub const SHIFT: u64 = 1 << 17;
pub const CONTROL: u64 = 1 << 18;
pub const OPTION: u64 = 1 << 19;
pub const COMMAND: u64 = 1 << 20;

/// A name this keyboard has no key for.
pub const UNKNOWN_KEY: Refusal = Refusal::new(EngineCode::InvalidKey, Reason::UnknownKey);

/// One key of the keyboard; `flag` is its modifier flag, 0 for any other key.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Key {
    pub code: u16,
    pub flag: u64,
}

const MODIFIERS: &[(&str, u16, u64)] = &[
    ("ctrl", 59, CONTROL),
    ("control", 59, CONTROL),
    ("alt", 58, OPTION),
    ("opt", 58, OPTION),
    ("option", 58, OPTION),
    ("shift", 56, SHIFT),
    ("cmd", 55, COMMAND),
    ("command", 55, COMMAND),
    ("meta", 55, COMMAND),
    ("super", 55, COMMAND),
    ("win", 55, COMMAND),
];

const NAMED: &[(&str, u16)] = &[
    ("enter", 36),
    ("return", 36),
    ("tab", 48),
    ("space", 49),
    ("backspace", 51),
    ("esc", 53),
    ("escape", 53),
    ("capslock", 57),
    ("numlock", 71),
    ("insert", 114),
    ("home", 115),
    ("pageup", 116),
    ("del", 117),
    ("delete", 117),
    ("end", 119),
    ("pagedown", 121),
    ("left", 123),
    ("arrowleft", 123),
    ("right", 124),
    ("arrowright", 124),
    ("down", 125),
    ("arrowdown", 125),
    ("up", 126),
    ("arrowup", 126),
    ("f1", 122),
    ("f2", 120),
    ("f3", 99),
    ("f4", 118),
    ("f5", 96),
    ("f6", 97),
    ("f7", 98),
    ("f8", 100),
    ("f9", 101),
    ("f10", 109),
    ("f11", 103),
    ("f12", 111),
    ("f13", 105),
    ("printscreen", 105),
    ("f14", 107),
    ("f15", 113),
    ("f16", 106),
    ("f17", 64),
    ("f18", 79),
    ("f19", 80),
    ("f20", 90),
];

const CHARACTERS: &[(char, u16)] = &[
    ('a', 0),
    ('s', 1),
    ('d', 2),
    ('f', 3),
    ('h', 4),
    ('g', 5),
    ('z', 6),
    ('x', 7),
    ('c', 8),
    ('v', 9),
    ('b', 11),
    ('q', 12),
    ('w', 13),
    ('e', 14),
    ('r', 15),
    ('y', 16),
    ('t', 17),
    ('1', 18),
    ('2', 19),
    ('3', 20),
    ('4', 21),
    ('6', 22),
    ('5', 23),
    ('=', 24),
    ('9', 25),
    ('7', 26),
    ('-', 27),
    ('8', 28),
    ('0', 29),
    (']', 30),
    ('o', 31),
    ('u', 32),
    ('[', 33),
    ('i', 34),
    ('p', 35),
    ('l', 37),
    ('j', 38),
    ('\'', 39),
    ('k', 40),
    (';', 41),
    ('\\', 42),
    (',', 43),
    ('/', 44),
    ('n', 45),
    ('m', 46),
    ('.', 47),
    ('`', 50),
];

/// The key `name` spells, in any case; `None` when this keyboard has no such key.
pub fn key(name: &str) -> Option<Key> {
    let name = name.trim().to_ascii_lowercase();
    if let Some(&(_, code, flag)) = MODIFIERS.iter().find(|(known, ..)| *known == name) {
        return Some(Key { code, flag });
    }
    let named = NAMED.iter().find(|(known, _)| *known == name);
    let code = named.map(|&(_, code)| code).or_else(|| {
        let mut characters = name.chars();
        let only = characters.next().filter(|_| characters.next().is_none())?;
        CHARACTERS
            .iter()
            .find(|(known, _)| *known == only)
            .map(|&(_, code)| code)
    })?;
    Some(Key { code, flag: 0 })
}
