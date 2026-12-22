//! What one tapped event is: which key or button it moves and whose it is, from the raw fields.

use omo_computer_core::backend::input_guard::{GuardInput, InputKind};

const LEFT_DOWN: u32 = 1;
const LEFT_UP: u32 = 2;
const RIGHT_DOWN: u32 = 3;
const RIGHT_UP: u32 = 4;
const MOVED: u32 = 5;
const LEFT_DRAGGED: u32 = 6;
const RIGHT_DRAGGED: u32 = 7;
pub(super) const KEY_DOWN: u32 = 10;
const KEY_UP: u32 = 11;
const FLAGS_CHANGED: u32 = 12;
const SCROLL: u32 = 22;
const TABLET_POINTER: u32 = 23;
const TABLET_PROXIMITY: u32 = 24;
const OTHER_DOWN: u32 = 25;
const OTHER_UP: u32 = 26;
const OTHER_DRAGGED: u32 = 27;
const DISABLED_BY_TIMEOUT: u32 = 0xFFFF_FFFE;
const DISABLED_BY_USER_INPUT: u32 = 0xFFFF_FFFF;

/// The events the tap asks for: every key and pointer type macOS documents.
#[cfg_attr(
    not(target_os = "macos"),
    expect(dead_code, reason = "read by the tap")
)]
pub const MASK: u64 = 1 << LEFT_DOWN
    | 1 << LEFT_UP
    | 1 << RIGHT_DOWN
    | 1 << RIGHT_UP
    | 1 << MOVED
    | 1 << LEFT_DRAGGED
    | 1 << RIGHT_DRAGGED
    | 1 << KEY_DOWN
    | 1 << KEY_UP
    | 1 << FLAGS_CHANGED
    | 1 << SCROLL
    | 1 << TABLET_POINTER
    | 1 << TABLET_PROXIMITY
    | 1 << OTHER_DOWN
    | 1 << OTHER_UP
    | 1 << OTHER_DRAGGED;

const ESCAPE: i64 = 53;

/// The fields of a tapped event the guard reads.
#[derive(Debug, Clone, Copy, Default)]
pub struct RawEvent {
    pub kind: u32,
    pub keycode: i64,
    pub button: i64,
    pub flags: u64,
    pub repeats: bool,
    /// `kCGEventSourceUserData`: 0 on hardware input.
    pub user_data: i64,
    /// This process posted it.
    pub is_own: bool,
    /// When it was posted: every tap that sees one event reads the same. 0 when it is not known.
    pub at: u64,
}

/// A key or button that can be held.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Held {
    Key(i64),
    Button(i64),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Act {
    Press {
        held: Held,
        repeats: bool,
    },
    Release(Held),
    Scroll,
    /// The pointer moved, with or without a button held.
    Move,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Tapped {
    Input {
        act: Act,
        input: GuardInput,
    },
    /// macOS turned the tap off.
    Disabled,
}

pub fn read(raw: RawEvent) -> Tapped {
    let key = Held::Key(raw.keycode);
    let press = |held| Act::Press {
        held,
        repeats: false,
    };
    let act = match raw.kind {
        DISABLED_BY_TIMEOUT | DISABLED_BY_USER_INPUT => return Tapped::Disabled,
        KEY_DOWN => Act::Press {
            held: key,
            repeats: raw.repeats,
        },
        KEY_UP => Act::Release(key),
        FLAGS_CHANGED if is_modifier_down(raw.keycode, raw.flags) => press(key),
        FLAGS_CHANGED => Act::Release(key),
        LEFT_DOWN | RIGHT_DOWN | OTHER_DOWN => press(Held::Button(raw.button)),
        LEFT_UP | RIGHT_UP | OTHER_UP => Act::Release(Held::Button(raw.button)),
        SCROLL => Act::Scroll,
        _ => Act::Move,
    };
    let kind = match act {
        Act::Press {
            held: Held::Key(ESCAPE),
            ..
        } => InputKind::Escape,
        Act::Press { .. } | Act::Release(_) | Act::Scroll | Act::Move => InputKind::Other,
    };
    let tag = (raw.user_data != 0).then(|| raw.user_data.cast_unsigned());
    Tapped::Input {
        act,
        input: GuardInput { kind, tag },
    }
}

/// Whether the modifier `keycode` is down after its `flagsChanged`. The pair's own bits tell the
/// left key from the right one; an event without them only has the shared bit. Caps Lock reports a
/// toggle and never a release, and an unknown modifier counts as pressed.
const fn is_modifier_down(keycode: i64, flags: u64) -> bool {
    let (shared, pair, own) = match keycode {
        59 => (0x4_0000, 0x2001, 0x1),
        62 => (0x4_0000, 0x2001, 0x2000),
        56 => (0x2_0000, 0x6, 0x2),
        60 => (0x2_0000, 0x6, 0x4),
        55 => (0x10_0000, 0x18, 0x8),
        54 => (0x10_0000, 0x18, 0x10),
        58 => (0x8_0000, 0x60, 0x20),
        61 => (0x8_0000, 0x60, 0x40),
        63 => (0x80_0000, 0, 0),
        _ => return true,
    };
    if flags & pair == 0 {
        flags & shared != 0
    } else {
        flags & own != 0
    }
}
