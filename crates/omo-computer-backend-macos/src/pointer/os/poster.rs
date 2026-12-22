//! Builds, stamps and posts the events to one process. SkyLight's per-process post is the only
//! entry point: the public name is the same function (`macos-spi.tsv:post-to-pid-distinct`), so
//! posting through both would deliver every event twice.

use crate::capture::os::cf::{CfRef, CgPoint, Owned};
use crate::capture::os::symbols;
use crate::pointer::event::StampedEvent;
use crate::pointer::recipe::Step;

/// `kCGEventSourceStateCombinedSessionState`.
const COMBINED_SESSION: i32 = 0;
/// Local mouse, local keyboard and system-defined events: none is suppressed.
const PERMIT_ALL: u32 = 0x01 | 0x02 | 0x04;
/// The two `CGEventSuppressionState` values.
const SUPPRESSION_STATES: [u32; 2] = [0, 1];

type PostToPid = unsafe extern "C" fn(i32, CfRef);
type SetInteger = unsafe extern "C" fn(CfRef, u32, i64);
type SetWindowLocation = unsafe extern "C" fn(CfRef, CgPoint);

#[link(name = "CoreGraphics", kind = "framework")]
unsafe extern "C" {
    fn CGEventSourceCreate(state: i32) -> CfRef;
    fn CGEventSourceSetLocalEventsSuppressionInterval(source: CfRef, seconds: f64);
    fn CGEventSourceSetLocalEventsFilterDuringSuppressionState(
        source: CfRef,
        filter: u32,
        state: u32,
    );
    fn CGEventCreateMouseEvent(source: CfRef, kind: u32, at: CgPoint, button: u32) -> CfRef;
    fn CGEventSetFlags(event: CfRef, flags: u64);
}

/// The resolved posting symbols.
pub struct Poster {
    post: PostToPid,
    set_integer: SetInteger,
    set_window_location: SetWindowLocation,
}

impl Poster {
    /// All three symbols, or `None` when one does not resolve: an event that could not name its
    /// window is never posted.
    pub fn probe() -> Option<Self> {
        Some(Self {
            post: symbols::lookup(c"SLEventPostToPid")?,
            set_integer: symbols::lookup(c"SLEventSetIntegerValueField")?,
            set_window_location: symbols::lookup(c"CGEventSetWindowLocation")?,
        })
    }

    /// Builds every event first, so `None` means nothing was posted.
    pub fn post(&self, steps: &[Step]) -> Option<()> {
        let source = source()?;
        let events: Vec<(i32, Owned)> = steps
            .iter()
            .map(|step| {
                let pid = i32::try_from(step.event.pid).ok()?;
                Some((pid, self.build(&source, &step.event)?))
            })
            .collect::<Option<_>>()?;
        for (step, (pid, event)) in steps.iter().zip(&events) {
            std::thread::sleep(step.wait);
            // SAFETY: the resolved symbol's signature; the event outlives the synchronous call.
            unsafe { (self.post)(*pid, event.get()) };
        }
        Some(())
    }

    pub(super) fn build(&self, source: &Owned, stamped: &StampedEvent) -> Option<Owned> {
        let (kind, button) = (stamped.kind.cg_type(), stamped.kind.cg_button());
        let at = CgPoint {
            x: stamped.at.x,
            y: stamped.at.y,
        };
        // SAFETY: a live event source and documented type and button values; +1 event or null.
        let event = Owned::new(unsafe { CGEventCreateMouseEvent(source.get(), kind, at, button) })?;
        // SAFETY: the event is live and both setters have the signatures named above.
        unsafe {
            CGEventSetFlags(event.get(), stamped.flags);
            for (field, value) in stamped.fields() {
                (self.set_integer)(event.get(), field, value);
            }
            let local = CgPoint {
                x: stamped.local.x,
                y: stamped.local.y,
            };
            (self.set_window_location)(event.get(), local);
        }
        Some(event)
    }
}

/// An event source that never holds back the user's own input after a post.
pub(super) fn source() -> Option<Owned> {
    // SAFETY: a documented state id; +1 source or null.
    let source = Owned::new(unsafe { CGEventSourceCreate(COMBINED_SESSION) })?;
    // SAFETY: the source is live and the masks and states are documented values.
    unsafe {
        CGEventSourceSetLocalEventsSuppressionInterval(source.get(), 0.0);
        for state in SUPPRESSION_STATES {
            CGEventSourceSetLocalEventsFilterDuringSuppressionState(
                source.get(),
                PERMIT_ALL,
                state,
            );
        }
    }
    Some(source)
}

#[cfg(test)]
mod tests {
    use omo_computer_core::params::{Button, Point};

    use super::*;
    use crate::pointer::event::Kind;

    #[link(name = "CoreGraphics", kind = "framework")]
    unsafe extern "C" {
        fn CGEventGetIntegerValueField(event: CfRef, field: u32) -> i64;
        fn CGEventGetType(event: CfRef) -> u32;
        fn CGEventGetLocation(event: CfRef) -> CgPoint;
        fn CGEventGetFlags(event: CfRef) -> u64;
    }

    #[test]
    fn a_built_event_carries_every_stamp() {
        let stamped = StampedEvent {
            kind: Kind::Down(Button::Right),
            at: Point { x: 150.0, y: 300.0 },
            local: Point { x: 50.0, y: 100.0 },
            pid: 4242,
            window: 101,
            phase: 3,
            clicks: 1,
            group: 77,
            tag: 0x6f6d_6f63,
            flags: 1 << 20,
        };
        let poster = Poster::probe().expect("the posting symbols resolve");
        let source = source().expect("an event source");
        let event = poster.build(&source, &stamped).expect("an event");
        // SAFETY: `event` is a live CGEvent for every read.
        unsafe {
            assert_eq!(CGEventGetType(event.get()), 3);
            let at = CGEventGetLocation(event.get());
            assert!((at.x - 150.0).abs() < 0.01 && (at.y - 300.0).abs() < 0.01);
            assert_eq!(CGEventGetFlags(event.get()) & (1 << 20), 1 << 20);
            for (field, value) in stamped.fields() {
                let read = CGEventGetIntegerValueField(event.get(), field);
                assert_eq!(read, value, "field {field}");
            }
        }
    }
}
