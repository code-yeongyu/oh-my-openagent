//! The long-lived handles a backend hands out, and the refusing handle each default returns.

use super::refusal::{BackendResult, Refusal};
use super::types::{AxEvent, EpochChange};
use crate::error::{EngineCode, Reason};

/// A listen-only stop listener that injected input cannot trigger.
pub trait StopListener: Send {
    /// Whether the user pressed the stop chord since the last poll.
    ///
    /// # Errors
    /// The listener cannot hear (deaf, parked or gone).
    fn poll_stop(&mut self) -> BackendResult<bool>;
}

/// The source of display, scale, session and lock changes that supersede frames and refs.
pub trait EpochSource: Send {
    /// The next change, or `None` when nothing changed.
    ///
    /// # Errors
    /// The backend has no epoch source.
    fn next_change(&mut self) -> BackendResult<Option<EpochChange>>;
}

/// The sRGB colour a session's marks are drawn in.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Colour {
    pub red: u8,
    pub green: u8,
    pub blue: u8,
}

impl Colour {
    /// Reads `#rrggbb`.
    #[must_use]
    pub fn parse(hex: &str) -> Option<Self> {
        let digits = hex.strip_prefix('#').filter(|digits| digits.len() == 6)?;
        if !digits.bytes().all(|digit| digit.is_ascii_hexdigit()) {
            return None;
        }
        let [_, red, green, blue] = u32::from_str_radix(digits, 16).ok()?.to_be_bytes();
        Some(Self { red, green, blue })
    }
}

/// The overlay, border and stop affordance shown while the engine drives the desktop.
pub trait Presence: Send {
    /// The colour of the session the surface stands for, given before the first [`Self::show`].
    /// A surface with one fixed look ignores it.
    fn set_colour(&mut self, colour: Colour) {
        let _ = colour;
    }

    /// Whether what `show` put up is still there. The lease ends when it is not. A surface that
    /// cannot be lost is always up.
    fn is_up(&mut self) -> bool {
        true
    }

    /// # Errors
    /// The surface cannot be shown.
    fn show(&mut self) -> BackendResult<()>;

    /// # Errors
    /// The surface cannot be hidden.
    fn hide(&mut self) -> BackendResult<()>;
}

/// A backend's monotonic clock in milliseconds, and its wait.
pub trait BackendClock {
    fn now_ms(&self) -> u64;
    /// Waits `ms` on this clock (a fake clock just advances).
    fn wait_ms(&self, ms: u64);
}

/// The accessibility observer events the settle and `waitFor` consume.
pub trait AxEventSource: Send {
    /// The next event, or `None` when none is pending.
    ///
    /// # Errors
    /// The backend has no observer.
    fn next_event(&mut self) -> BackendResult<Option<AxEvent>>;
}

/// The epoch source of a backend that has none: every read refuses with
/// `Internal{epoch_source_unsupported}`.
#[derive(Debug, Clone, Copy, Default)]
pub struct NoEpochSource;

impl EpochSource for NoEpochSource {
    fn next_change(&mut self) -> BackendResult<Option<EpochChange>> {
        Err(Refusal::new(
            EngineCode::Internal,
            Reason::EpochSourceUnsupported,
        ))
    }
}

#[cfg(test)]
mod colour_tests {
    use super::Colour;

    #[test]
    fn a_colour_is_six_hex_digits_after_a_hash() {
        let colour = Colour {
            red: 0x15,
            green: 0x5D,
            blue: 0xFC,
        };
        assert_eq!(Colour::parse("#155dfc"), Some(colour));
        for bad in ["155dfc", "#155df", "#155dfc0", "#+55dfc", "#15\u{e9}dfc"] {
            assert_eq!(Colour::parse(bad), None, "{bad}");
        }
    }
}

/// The event source of a backend without an accessibility observer: every read refuses with
/// `AxUnsupported{ax_events_unsupported}`.
#[derive(Debug, Clone, Copy, Default)]
pub struct NoAxEvents;

impl AxEventSource for NoAxEvents {
    fn next_event(&mut self) -> BackendResult<Option<AxEvent>> {
        Err(Refusal::new(
            EngineCode::AxUnsupported,
            Reason::AxEventsUnsupported,
        ))
    }
}
