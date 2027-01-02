//! What one tap is for. Both kinds run on the same thread code; only a lease's guard may withhold.

use std::sync::Arc;
use std::time::Instant;

use super::chord::StopLatch;
use super::event::{read, RawEvent, Tapped};
use super::report::Report;
use super::watch::{Fate, Watch};

pub enum Duty {
    /// Withholds the user's input while a lease lives.
    Guard(Watch),
    /// Hears the stop chord and withholds nothing.
    Listen(Ear),
}

impl Duty {
    pub fn on_event(&mut self, raw: RawEvent, now: Instant) -> Fate {
        match self {
            Self::Guard(watch) => watch.on_event(raw, now),
            Self::Listen(ear) => {
                ear.on_event(raw, now);
                Fate::Pass
            }
        }
    }

    /// Whether this duty has nothing left to withhold and its tap may go.
    pub fn is_drained(&self, now: Instant) -> bool {
        match self {
            Self::Guard(watch) => watch.is_drained(now),
            Self::Listen(_) => false,
        }
    }
}

/// The listening tap's side of the stop chord.
pub struct Ear {
    latch: Arc<StopLatch>,
    report: Arc<Report>,
}

impl Ear {
    pub const fn new(latch: Arc<StopLatch>, report: Arc<Report>) -> Self {
        Self { latch, report }
    }

    fn on_event(&self, raw: RawEvent, now: Instant) {
        match read(raw) {
            Tapped::Disabled => self.report.lose(now),
            Tapped::Input { .. } if self.latch.is_chord(&raw) => self.latch.press(raw.at),
            Tapped::Input { .. } => {}
        }
    }
}
