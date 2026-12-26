//! What one hooked event is: which key or button it moves and whose it is, from the raw fields.

use omo_computer_core::backend::input_guard::{GuardInput, InputKind};

const LBUTTONDOWN: u32 = 0x201;
const LBUTTONUP: u32 = 0x202;
const RBUTTONDOWN: u32 = 0x204;
const RBUTTONUP: u32 = 0x205;
const MBUTTONDOWN: u32 = 0x207;
const MBUTTONUP: u32 = 0x208;
const MOUSEWHEEL: u32 = 0x20A;
const XBUTTONDOWN: u32 = 0x20B;
const XBUTTONUP: u32 = 0x20C;
const MOUSEHWHEEL: u32 = 0x20E;

const ESCAPE: u32 = 0x1B;

const LOW_HALF: u64 = 0xFFFF_FFFF;

/// The fields of a hooked event the guard reads. `tag` is `dwExtraInfo`: 0 on hardware input, and
/// only its low half is the sender's in a mouse event.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RawEvent {
    Key {
        code: u32,
        up: bool,
        tag: u64,
    },
    /// `data` names the button of an `XBUTTON` message in its high word.
    Mouse {
        message: u32,
        data: u32,
        tag: u64,
    },
}

/// A key or button that can be held.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Held {
    Key(u32),
    Left,
    Right,
    Middle,
    Extra(u32),
}

impl Held {
    pub const ESCAPE: Self = Self::Key(ESCAPE);

    /// How many bits [`Self::bit`] needs.
    pub const COUNT: usize = 0x105;

    /// A number of its own: virtual keys fit a byte, and Windows knows two extra buttons.
    pub const fn bit(self) -> usize {
        match self {
            Self::Key(code) => (code & 0xFF) as usize,
            Self::Left => 0x100,
            Self::Right => 0x101,
            Self::Middle => 0x102,
            Self::Extra(button) => 0x103 + (button & 1) as usize,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Act {
    Press(Held),
    Release(Held),
    Scroll,
    Move,
}

/// `engine` is the tag the engine sends its own input with.
pub fn read(raw: RawEvent, engine: Option<u64>) -> (Act, GuardInput) {
    let (act, tag) = match raw {
        RawEvent::Key { code, up, tag } => {
            let key = Held::Key(code);
            let act = if up {
                Act::Release(key)
            } else {
                Act::Press(key)
            };
            (act, tag)
        }
        RawEvent::Mouse { message, data, tag } => {
            (mouse(message, Held::Extra(data >> 16)), whole(tag, engine))
        }
    };
    let kind = if act == Act::Press(Held::ESCAPE) {
        InputKind::Escape
    } else {
        InputKind::Other
    };
    let tag = (tag != 0).then_some(tag);
    (act, GuardInput { kind, tag })
}

/// The tag a mouse event was sent with. Windows hands a low-level mouse hook its low half alone, so
/// one that matches the engine's there is the engine's.
const fn whole(seen: u64, engine: Option<u64>) -> u64 {
    match engine {
        Some(tag) if seen & LOW_HALF != 0 && (seen ^ tag) & LOW_HALF == 0 => tag,
        Some(_) | None => seen,
    }
}

const fn mouse(message: u32, extra: Held) -> Act {
    match message {
        LBUTTONDOWN => Act::Press(Held::Left),
        LBUTTONUP => Act::Release(Held::Left),
        RBUTTONDOWN => Act::Press(Held::Right),
        RBUTTONUP => Act::Release(Held::Right),
        MBUTTONDOWN => Act::Press(Held::Middle),
        MBUTTONUP => Act::Release(Held::Middle),
        XBUTTONDOWN => Act::Press(extra),
        XBUTTONUP => Act::Release(extra),
        MOUSEWHEEL | MOUSEHWHEEL => Act::Scroll,
        _ => Act::Move,
    }
}
