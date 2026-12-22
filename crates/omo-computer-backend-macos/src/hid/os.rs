//! [`HidOs`] on macOS: events built like the background routes', posted where hardware input enters.

use omo_computer_core::params::Point;

use super::{HidEvent, HidOs};
use crate::capture::os::cf::{CfRef, CgPoint, Owned};
use crate::keys::os::event::{Poster, USER_DATA_FIELD};
use crate::pointer::os::poster::source;

/// `kCGHIDEventTap`.
const HID_TAP: u32 = 0;
/// `kCGMouseEventClickState`.
const CLICK_STATE: u32 = 1;
/// `kCGScrollEventUnitPixel`.
const PIXELS: u32 = 0;

#[link(name = "CoreGraphics", kind = "framework")]
unsafe extern "C" {
    fn CGEventCreate(source: CfRef) -> CfRef;
    fn CGEventGetLocation(event: CfRef) -> CgPoint;
    fn CGEventCreateMouseEvent(source: CfRef, kind: u32, at: CgPoint, button: u32) -> CfRef;
    fn CGEventCreateScrollWheelEvent2(
        source: CfRef,
        units: u32,
        wheels: u32,
        up: i32,
        left: i32,
        depth: i32,
    ) -> CfRef;
    fn CGEventSetFlags(event: CfRef, flags: u64);
    fn CGEventSetIntegerValueField(event: CfRef, field: u32, value: i64);
    fn CGEventPost(tap: u32, event: CfRef);
}

/// Where the pointer is.
pub fn pointer() -> Option<Point> {
    // SAFETY: plain call; +1 event or null.
    let event = Owned::new(unsafe { CGEventCreate(std::ptr::null()) })?;
    // SAFETY: `event` is a live CGEvent.
    let at = unsafe { CGEventGetLocation(event.get()) };
    Some(Point { x: at.x, y: at.y })
}

/// The global event stream.
pub struct Stream {
    source: Owned,
    keys: Poster,
}

// SAFETY: an event source is an immutable CoreFoundation object after `open`, and the stream is used
// by one thread at a time (`&mut self`).
unsafe impl Send for Stream {}

impl Stream {
    #[must_use]
    pub fn open() -> Option<Self> {
        Some(Self {
            source: source()?,
            keys: Poster::probe()?,
        })
    }

    fn build(&self, event: &HidEvent) -> Option<Owned> {
        let (built, flags, tag) = match event {
            HidEvent::Key(key) => return self.keys.build(key),
            HidEvent::Pointer {
                kind,
                at,
                clicks,
                flags,
                tag,
            } => {
                let at = CgPoint { x: at.x, y: at.y };
                // SAFETY: a live source and documented type and button values; +1 event or null.
                let event = Owned::new(unsafe {
                    CGEventCreateMouseEvent(self.source.get(), kind.cg_type(), at, kind.cg_button())
                })?;
                // SAFETY: a live event.
                unsafe { CGEventSetIntegerValueField(event.get(), CLICK_STATE, *clicks) };
                (event, flags, tag)
            }
            HidEvent::Wheel {
                down,
                right,
                flags,
                tag,
            } => {
                // SAFETY: a live source; two wheels, positive up and to the left; +1 event or null.
                let event = Owned::new(unsafe {
                    CGEventCreateScrollWheelEvent2(
                        self.source.get(),
                        PIXELS,
                        2,
                        down.saturating_neg(),
                        right.saturating_neg(),
                        0,
                    )
                })?;
                (event, flags, tag)
            }
        };
        // SAFETY: a live event; the flags are always written, or the user's modifiers would show.
        unsafe {
            CGEventSetFlags(built.get(), *flags);
            CGEventSetIntegerValueField(built.get(), USER_DATA_FIELD, tag.cast_signed());
        }
        Some(built)
    }
}

impl HidOs for Stream {
    fn pointer(&mut self) -> Option<Point> {
        pointer()
    }

    fn post(&mut self, events: &[HidEvent]) -> bool {
        let built: Option<Vec<_>> = events.iter().map(|event| self.build(event)).collect();
        let Some(built) = built else {
            return false;
        };
        for event in built {
            // SAFETY: a live event that outlives the synchronous call.
            unsafe { CGEventPost(HID_TAP, event.get()) };
        }
        true
    }
}

#[cfg(test)]
mod tests {
    use omo_computer_core::params::Button;

    use super::*;
    use crate::pointer::event::Kind;

    #[link(name = "CoreGraphics", kind = "framework")]
    unsafe extern "C" {
        fn CGEventGetType(event: CfRef) -> u32;
        fn CGEventGetFlags(event: CfRef) -> u64;
        fn CGEventGetIntegerValueField(event: CfRef, field: u32) -> i64;
    }

    /// Nothing is posted: the guard of a lease reads these stamps.
    #[test]
    fn every_built_event_carries_the_tag_and_only_the_calls_modifiers() {
        const TAG: u64 = 0xD00D_FEED_0000_0001;
        const FLAGS: u64 = crate::keys::keymap::COMMAND;
        let stream = Stream::open().expect("an event source");
        let press = HidEvent::Pointer {
            kind: Kind::Down(Button::Right),
            at: Point { x: 10.0, y: 20.0 },
            clicks: 2,
            flags: FLAGS,
            tag: TAG,
        };
        let wheel = HidEvent::Wheel {
            down: 3,
            right: 0,
            flags: FLAGS,
            tag: TAG,
        };
        for (event, kind) in [(press, 3), (wheel, 22)] {
            let built = stream.build(&event).expect("an event");
            // SAFETY: a live event for every read.
            unsafe {
                assert_eq!(CGEventGetType(built.get()), kind);
                assert_eq!(CGEventGetFlags(built.get()) & FLAGS, FLAGS);
                let tag = CGEventGetIntegerValueField(built.get(), USER_DATA_FIELD);
                assert_eq!(tag, TAG.cast_signed());
            }
        }
    }
}
