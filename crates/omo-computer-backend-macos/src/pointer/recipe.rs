//! The measured click: a hover, two location-less primer taps, then the press and release.

use std::time::Duration;

use omo_computer_core::params::{Button, Point};

use super::event::{Kind, StampedEvent};
use super::seam::Target;

/// The primer taps carry no location, so no control is hit by them.
const NOWHERE: Point = Point { x: -1.0, y: -1.0 };

const AFTER_HOVER: Duration = Duration::from_millis(15);
const AFTER_EVENT: Duration = Duration::from_millis(1);
/// The primer's settle: one event gap and the 100 ms the probe left before the press.
const AFTER_PRIMER: Duration = Duration::from_millis(101);
const BETWEEN_CLICKS: Duration = Duration::from_millis(80);

/// One event and the pause the recipe leaves before it. A per-process post has no reply to wait
/// for, so the measured pauses are part of the recipe.
#[derive(Debug, Clone, PartialEq)]
pub struct Step {
    pub wait: Duration,
    pub event: StampedEvent,
}

/// One gesture on one window: what all its events share.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Gesture {
    pub target: Target,
    pub at: Point,
    pub group: i64,
}

impl Gesture {
    fn event(&self, kind: Kind, (phase, clicks): (i64, i64), tag: u64) -> StampedEvent {
        StampedEvent {
            kind,
            at: self.at,
            local: Point {
                x: self.at.x - self.target.bounds.x,
                y: self.at.y - self.target.bounds.y,
            },
            pid: self.target.pid,
            window: self.target.number,
            phase,
            clicks,
            group: self.group,
            tag,
            flags: 0,
        }
    }

    pub(super) fn hover(&self, tag: u64) -> Step {
        Step {
            wait: Duration::ZERO,
            event: self.event(Kind::Move, (2, 0), tag),
        }
    }

    /// The taps before the first press of a gesture.
    pub(super) fn primer(&self, tag: u64) -> [Step; 2] {
        let tap = |kind, phase| StampedEvent {
            at: NOWHERE,
            local: NOWHERE,
            ..self.event(kind, (phase, 1), tag)
        };
        [
            Step {
                wait: AFTER_HOVER,
                event: tap(Kind::Down(Button::Left), 1),
            },
            Step {
                wait: AFTER_EVENT,
                event: tap(Kind::Up(Button::Left), 2),
            },
        ]
    }

    /// The press of click number `clicks`. The pause before it is [`before_press`].
    pub(super) fn press(&self, button: Button, clicks: i64, tag: u64, flags: u64) -> Step {
        Step {
            wait: Duration::ZERO,
            event: StampedEvent {
                flags,
                ..self.event(Kind::Down(button), (3, clicks), tag)
            },
        }
    }
}

/// The pause before the press of click number `clicks`. It is apart from the press, so that the
/// window can be looked at after it.
pub(super) const fn before_press(clicks: i64) -> Duration {
    if clicks > 1 {
        BETWEEN_CLICKS
    } else {
        AFTER_PRIMER
    }
}

/// The event that follows `last` while its button is down.
pub(super) fn follow(last: &StampedEvent, kind: Kind) -> Step {
    Step {
        wait: AFTER_EVENT,
        event: StampedEvent {
            kind,
            ..last.clone()
        },
    }
}
