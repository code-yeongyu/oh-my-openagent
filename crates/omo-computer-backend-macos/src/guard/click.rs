//! What the guard did with the user's last click, for a wait that sees a click in the hardware state and
//! has to know whether it reached an app.

#[cfg(all(test, loom))]
use loom::sync::atomic::{AtomicU64, Ordering};
#[cfg(not(all(test, loom)))]
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Instant;

use super::watch::Fate;

/// Written by the tap's thread alone.
#[derive(Debug)]
pub struct LastClick {
    start: Instant,
    /// Nanoseconds from `start` to the verdict, rounded up, above one bit that says withheld; 0 before
    /// the first click.
    word: AtomicU64,
}

impl Default for LastClick {
    fn default() -> Self {
        Self {
            start: Instant::now(),
            word: AtomicU64::new(0),
        }
    }
}

impl LastClick {
    pub fn judged(&self, now: Instant, fate: Fate) {
        let word = self.since_start(now).saturating_add(1) << 1;
        let word = word | u64::from(fate == Fate::Withhold);
        self.word.store(word, Ordering::SeqCst);
    }

    /// What became of the user's last click, made at `click`. `None` when the guard has not judged it:
    /// its last verdict is older.
    pub fn fate(&self, click: Instant) -> Option<Fate> {
        let word = self.word.load(Ordering::SeqCst);
        if word >> 1 <= self.since_start(click) {
            return None;
        }
        Some(if word & 1 == 1 {
            Fate::Withhold
        } else {
            Fate::Pass
        })
    }

    fn since_start(&self, at: Instant) -> u64 {
        let nanos = at.saturating_duration_since(self.start).as_nanos();
        u64::try_from(nanos).unwrap_or(u64::MAX)
    }
}
