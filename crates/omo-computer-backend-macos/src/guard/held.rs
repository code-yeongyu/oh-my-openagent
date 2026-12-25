//! The keys no app saw go down, by the lease that withheld them, and the limit of each lease.

#[cfg(all(test, loom))]
use loom::sync::atomic::{AtomicU64, Ordering};
#[cfg(not(all(test, loom)))]
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use super::event::Held;

/// How long a key or button whose press was withheld is kept from the apps after the user's Escape
/// or the end of the lease: its repeats and its release. Past it the user's input wins.
///
/// Measured from the disarm of the lease that withheld the press; a lease that takes the drain over
/// does not change it. An Escape that ends a running lease is disarmed within the session's 500 ms return
/// window, so a held key is withheld for at most about 2.5 s in total.
pub const DRAIN_WITHIN: Duration = Duration::from_secs(2);

const WORDS: usize = 6;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Source {
    Engine,
    User,
}

/// Just the presses of one lease no app saw. Its guard and every guard that takes its drain over share
/// it, so a key that comes up is up for all of them.
#[derive(Debug, Default)]
pub struct HeldSet {
    words: [AtomicU64; WORDS],
    until: OnceLock<Instant>,
}

impl HeldSet {
    /// Keycodes 0..=127 and buttons 0..=63. Another code has no place, so its press is never withheld
    /// from the user's apps.
    fn index((source, held): (Source, Held)) -> Option<(usize, u64)> {
        let base = match source {
            Source::User => 0,
            Source::Engine => 3,
        };
        match held {
            Held::Key(code) if (0..128).contains(&code) => {
                let code = u32::try_from(code).ok()?;
                Some((
                    base + usize::try_from(code / 64).ok()?,
                    1_u64 << (code % 64),
                ))
            }
            Held::Button(button) if (0..64).contains(&button) => {
                let button = u32::try_from(button).ok()?;
                Some((base + 2, 1_u64 << button))
            }
            _ => None,
        }
    }

    pub fn fits(source: Source, held: Held) -> bool {
        Self::index((source, held)).is_some()
    }

    /// Whether the key was not there before.
    pub fn insert(&self, source: Source, held: Held) -> bool {
        let Some((word, bit)) = Self::index((source, held)) else {
            return false;
        };
        self.words[word].fetch_or(bit, Ordering::SeqCst) & bit == 0
    }

    /// Whether the key was there.
    pub fn remove(&self, source: Source, held: Held) -> bool {
        let Some((word, bit)) = Self::index((source, held)) else {
            return false;
        };
        self.words[word].fetch_and(!bit, Ordering::SeqCst) & bit != 0
    }

    pub fn contains(&self, source: Source, held: Held) -> bool {
        let Some((word, bit)) = Self::index((source, held)) else {
            return false;
        };
        self.words[word].load(Ordering::SeqCst) & bit != 0
    }

    pub fn is_empty(&self) -> bool {
        self.words
            .iter()
            .all(|word| word.load(Ordering::SeqCst) == 0)
    }

    /// The end of its lease fixes the limit; a takeover keeps it.
    pub fn close(&self, now: Instant) {
        self.until
            .get_or_init(|| now.checked_add(DRAIN_WITHIN).unwrap_or(now));
    }

    /// Never while its lease runs.
    pub fn expired(&self, now: Instant) -> bool {
        self.until.get().is_some_and(|until| now >= *until)
    }

    fn is_over(&self, now: Instant) -> bool {
        self.is_empty() || self.expired(now)
    }
}

/// What one guard withholds: the presses of its own lease, and the drains it took over.
#[derive(Debug, Default)]
pub struct Withheld {
    own: Arc<HeldSet>,
    earlier: Vec<Arc<HeldSet>>,
}

impl Withheld {
    /// Nothing of its own yet, and what `last` still withholds at `now`.
    pub fn taking_over(last: &Self, now: Instant) -> Self {
        let drains = last.earlier.iter().chain([&last.own]);
        Self {
            own: Arc::default(),
            earlier: drains.filter(|set| !set.is_over(now)).cloned().collect(),
        }
    }

    pub fn own(&self) -> &HeldSet {
        &self.own
    }

    /// The set that has the key. A key is in one at most.
    pub fn holding(&self, source: Source, held: Held) -> Option<Arc<HeldSet>> {
        let mut sets = [&self.own].into_iter().chain(&self.earlier);
        sets.find(|set| set.contains(source, held)).cloned()
    }

    /// The key went down again: whichever drain it was in, it is a press of this lease now.
    pub fn press(&self, source: Source, held: Held) {
        for set in &self.earlier {
            set.remove(source, held);
        }
        self.own.insert(source, held);
    }

    /// Whether every lease's drain is empty or past its limit.
    pub fn is_over(&self, now: Instant) -> bool {
        self.own.is_over(now) && self.earlier.iter().all(|set| set.is_over(now))
    }
}
