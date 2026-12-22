//! The Windows record of one packet.

use windows::Win32::UI::Input::KeyboardAndMouse::{
    MapVirtualKeyW, INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBDINPUT, KEYBD_EVENT_FLAGS,
    KEYEVENTF_EXTENDEDKEY, KEYEVENTF_KEYUP, KEYEVENTF_UNICODE, MAPVK_VK_TO_VSC,
    MOUSEEVENTF_ABSOLUTE, MOUSEEVENTF_HWHEEL, MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP,
    MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP, MOUSEEVENTF_MOVE, MOUSEEVENTF_RIGHTDOWN,
    MOUSEEVENTF_RIGHTUP, MOUSEEVENTF_VIRTUALDESK, MOUSEEVENTF_WHEEL, MOUSEINPUT, MOUSE_EVENT_FLAGS,
    VIRTUAL_KEY,
};

use crate::foreground::input::{Button, Packet};
use crate::foreground::keys::is_extended;

/// The tag travels in `dwExtraInfo`, which is as wide as a pointer.
const _: () = assert!(usize::BITS == u64::BITS);

pub(super) fn record(packet: Packet, tag: u64) -> INPUT {
    let tag = usize::try_from(tag).unwrap_or_default();
    let mouse = |flags: MOUSE_EVENT_FLAGS, x: i32, y: i32, data: i32| INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx: x,
                dy: y,
                mouseData: data.cast_unsigned(),
                dwFlags: flags,
                time: 0,
                dwExtraInfo: tag,
            },
        },
    };
    let key = |key: u16, scan: u16, flags: KEYBD_EVENT_FLAGS, down: bool| INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: VIRTUAL_KEY(key),
                wScan: scan,
                dwFlags: if down { flags } else { flags | KEYEVENTF_KEYUP },
                time: 0,
                dwExtraInfo: tag,
            },
        },
    };
    match packet {
        Packet::Blank => mouse(MOUSE_EVENT_FLAGS(0), 0, 0, 0),
        Packet::Move { x, y } => mouse(
            MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
            x,
            y,
            0,
        ),
        Packet::Button { button, down } => {
            let flags = match (button, down) {
                (Button::Left, true) => MOUSEEVENTF_LEFTDOWN,
                (Button::Left, false) => MOUSEEVENTF_LEFTUP,
                (Button::Right, true) => MOUSEEVENTF_RIGHTDOWN,
                (Button::Right, false) => MOUSEEVENTF_RIGHTUP,
                (Button::Middle, true) => MOUSEEVENTF_MIDDLEDOWN,
                (Button::Middle, false) => MOUSEEVENTF_MIDDLEUP,
            };
            mouse(flags, 0, 0, 0)
        }
        Packet::Wheel { delta } => mouse(MOUSEEVENTF_WHEEL, 0, 0, delta),
        Packet::HorizontalWheel { delta } => mouse(MOUSEEVENTF_HWHEEL, 0, 0, delta),
        Packet::Key { key: code, down } => {
            // SAFETY: a table lookup by value.
            let scan = unsafe { MapVirtualKeyW(u32::from(code), MAPVK_VK_TO_VSC) };
            let flags = if is_extended(code) {
                KEYEVENTF_EXTENDEDKEY
            } else {
                KEYBD_EVENT_FLAGS(0)
            };
            key(code, u16::try_from(scan).unwrap_or_default(), flags, down)
        }
        Packet::Unit { unit, down } => key(0, unit, KEYEVENTF_UNICODE, down),
    }
}
