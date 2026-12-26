//! The stop chord as raw key events show it. They carry keycodes and no modifier state, so the
//! keys that are down are tracked here, and the chord fires when its trigger goes down while
//! every modifier is held.

use std::collections::BTreeSet;

use omo_computer_safety::protected::Chord;

use super::KeyMap;

/// Every modifier of the canonical spelling with the keysyms that count as it, left and right.
/// X has one key for both `cmd` and `win`.
const MODIFIERS: [(&str, &[u32]); 5] = [
    ("ctrl", &[0xffe3, 0xffe4]),
    ("alt", &[0xffe9, 0xffea, 0xffe7, 0xffe8]),
    ("shift", &[0xffe1, 0xffe2]),
    ("cmd", &[0xffeb, 0xffec]),
    ("win", &[0xffeb, 0xffec]),
];

const KEYS: [(&str, u32); 7] = [
    ("escape", 0xff1b),
    ("enter", 0xff0d),
    ("tab", 0xff09),
    ("space", 0x20),
    ("backspace", 0xff08),
    ("delete", 0xffff),
    ("pause", 0xff13),
];

fn key(name: &str) -> Option<u32> {
    if let Some((_, keysym)) = KEYS.iter().find(|(known, _)| *known == name) {
        return Some(*keysym);
    }
    if let Some(number) = name
        .strip_prefix('f')
        .and_then(|digits| digits.parse::<u32>().ok())
    {
        return (1..=24).contains(&number).then(|| 0xffbd + number);
    }
    match name.as_bytes() {
        [byte] if byte.is_ascii_lowercase() || byte.is_ascii_digit() => Some(u32::from(*byte)),
        _ => None,
    }
}

/// The stop chord as keysyms: one key and the modifiers held with it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StopKeys {
    trigger: u32,
    modifiers: Vec<&'static [u32]>,
}

/// The keycodes [`StopKeys`] have on one keymap.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StopCodes {
    trigger: BTreeSet<u8>,
    modifiers: Vec<BTreeSet<u8>>,
}

impl StopKeys {
    /// `None` for text the engine's chord parser refuses, a key X11 has no name for here, or a
    /// key without a modifier: a bare key would stop on ordinary typing.
    #[must_use]
    pub fn parse(text: &str) -> Option<Self> {
        let canonical = Chord::parse(text)?.canonical();
        let (modifiers, trigger) = canonical.rsplit_once('+')?;
        let keysyms = |part: &str| {
            MODIFIERS
                .iter()
                .find(|(name, _)| *name == part)
                .map(|(_, keysyms)| *keysyms)
        };
        Some(Self {
            trigger: key(trigger)?,
            modifiers: modifiers.split('+').map(keysyms).collect::<Option<_>>()?,
        })
    }

    /// `None` when the keymap cannot type one of its keys.
    #[must_use]
    pub fn on(&self, keymap: &KeyMap) -> Option<StopCodes> {
        let codes = |keysyms: &[u32]| -> Option<BTreeSet<u8>> {
            let codes: BTreeSet<u8> = keysyms
                .iter()
                .flat_map(|&keysym| keymap.codes(keysym))
                .collect();
            (!codes.is_empty()).then_some(codes)
        };
        Some(StopCodes {
            trigger: codes(&[self.trigger])?,
            modifiers: self
                .modifiers
                .iter()
                .map(|group| codes(group))
                .collect::<Option<_>>()?,
        })
    }
}

/// The keycodes down on physical keyboards.
#[derive(Debug, Default)]
pub struct Down(BTreeSet<u8>);

impl Down {
    pub fn holding(codes: impl IntoIterator<Item = u8>) -> Self {
        Self(codes.into_iter().collect())
    }

    /// Records a press; `true` when it completes the chord. Other keys held beside it do not
    /// matter: a stop is never missed for a stray key.
    pub fn press(&mut self, code: u8, chord: &StopCodes) -> bool {
        self.0.insert(code);
        let held = |group: &BTreeSet<u8>| !group.is_disjoint(&self.0);
        chord.trigger.contains(&code) && chord.modifiers.iter().all(held)
    }

    pub fn release(&mut self, code: u8) {
        self.0.remove(&code);
    }
}
