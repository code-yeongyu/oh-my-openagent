//! Whether the tap's thread still runs. macOS turns a stalled tap off only when an input has waited
//! on it for about a second; the session sees a stopped pulse sooner and needs no input for it.

use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

const STALLED_AFTER: Duration = Duration::from_millis(500);

pub struct Pulse {
    start: Instant,
    beat_ms: AtomicU64,
}

impl Pulse {
    pub const fn new(start: Instant) -> Self {
        Self {
            start,
            beat_ms: AtomicU64::new(0),
        }
    }

    fn since_start(&self, now: Instant) -> u64 {
        u64::try_from(now.duration_since(self.start).as_millis()).unwrap_or(u64::MAX)
    }

    pub fn beat(&self, now: Instant) {
        self.beat_ms.store(self.since_start(now), Ordering::SeqCst);
    }

    pub fn is_stalled(&self, now: Instant) -> bool {
        let silent = self
            .since_start(now)
            .saturating_sub(self.beat_ms.load(Ordering::SeqCst));
        Duration::from_millis(silent) >= STALLED_AFTER
    }
}
