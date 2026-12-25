//! What the hooks' thread saw and the session has not read, and whether the guard still judges.
//!
//! All of it is one atomic word. The judge withholds an event only after it recorded that here, and a
//! word that was closed takes no record, so an event is either answered to the session or passed to
//! the apps, however long the hooks' thread was away in between. No side ever waits for the other.

use std::sync::atomic::{AtomicU64, AtomicU8, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use omo_computer_core::backend::input_guard::GuardSignal;

use super::event::Held;

const ESCAPE: u8 = 1;
const HUMAN: u8 = 2;
/// A press by the user was withheld, and its key or button is still down.
const DOWN: u8 = 4;
/// The lease ended: nothing is judged any more, and what is down is kept from the apps until it
/// comes up.
const ENDED: u8 = 8;
/// From here on nothing is withheld.
const CLOSED: u8 = 16;
/// The next lease's hooks withhold what is still down.
const TAKEN_OVER: u8 = 32;

/// Keys and buttons, one bit each. No thread waits for another to read or change it.
#[derive(Debug, Default)]
pub struct Keys([AtomicU64; Held::COUNT.div_ceil(64)]);

impl Keys {
    const fn place(key: Held) -> (usize, u64) {
        (key.bit() / 64, 1 << (key.bit() % 64))
    }

    pub fn has(&self, key: Held) -> bool {
        let (word, bit) = Self::place(key);
        self.0[word].load(Ordering::SeqCst) & bit != 0
    }

    pub fn add(&self, key: Held) {
        let (word, bit) = Self::place(key);
        self.0[word].fetch_or(bit, Ordering::SeqCst);
    }

    /// Whether it was there.
    pub fn remove(&self, key: Held) -> bool {
        let (word, bit) = Self::place(key);
        self.0[word].fetch_and(!bit, Ordering::SeqCst) & bit != 0
    }

    fn is_empty(&self) -> bool {
        self.0.iter().all(|word| word.load(Ordering::SeqCst) == 0)
    }
}

/// What the judge withholds an event for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Record {
    pub signal: Option<GuardSignal>,
    /// The event is a press by the user.
    pub is_press: bool,
}

#[derive(Debug, Default)]
pub struct Report {
    word: AtomicU8,
    /// When a drain is over whatever is still down. Set before the lease ends.
    until: OnceLock<Instant>,
    /// The user's keys and buttons whose press was withheld and that are still down. Two leases'
    /// hooks use it while one takes the drain of the other over, so a key that comes up is up for both.
    pub down: Keys,
    /// The user's presses this guard let through and that are still down. The next lease's hooks may
    /// go in while one is on its way to an app.
    pub seen: Keys,
    /// When the hooks' thread last ran, in nanoseconds since it first did.
    began: OnceLock<Instant>,
    ran: AtomicU64,
    /// Drains of earlier leases this one took over, each with a limit of its own.
    earlier: Vec<Arc<Self>>,
}

/// An Escape is answered before a key that came earlier.
const fn strongest(word: u8) -> Option<GuardSignal> {
    if word & ESCAPE != 0 {
        Some(GuardSignal::Escape)
    } else if word & HUMAN != 0 {
        Some(GuardSignal::Human)
    } else {
        None
    }
}

impl Report {
    /// The report of a lease that goes on withholding what `last` still does.
    pub fn taking_over(last: Option<&Arc<Self>>, now: Instant) -> Self {
        let drains = last
            .into_iter()
            .flat_map(|last| last.earlier.iter().chain([last]));
        Self {
            earlier: drains
                .filter(|drain| !drain.is_over(now))
                .cloned()
                .collect(),
            ..Self::default()
        }
    }

    /// The drain that was taken over with `key` still down.
    pub fn earlier(&self, key: Held) -> Option<Arc<Self>> {
        self.earlier
            .iter()
            .find(|drain| drain.down.has(key))
            .cloned()
    }

    /// Whether the key was withheld until now.
    pub fn let_go(&self, key: Held) -> bool {
        let was_withheld = self.down.remove(key);
        if was_withheld && self.down.is_empty() {
            self.word.fetch_and(!DOWN, Ordering::SeqCst);
        }
        was_withheld
    }

    pub fn runs(&self, now: Instant) {
        let began = *self.began.get_or_init(|| now);
        let ran = now.saturating_duration_since(began).as_nanos();
        let ran = u64::try_from(ran).unwrap_or(u64::MAX);
        self.ran.store(ran, Ordering::SeqCst);
    }

    /// Whether the hooks' thread ran within `time`, or never did yet.
    pub fn ran_within(&self, time: Duration, now: Instant) -> bool {
        self.began.get().is_none_or(|began| {
            let ran = *began + Duration::from_nanos(self.ran.load(Ordering::SeqCst));
            now.saturating_duration_since(ran) <= time
        })
    }

    fn has(&self, bit: u8) -> bool {
        self.word.load(Ordering::SeqCst) & bit != 0
    }

    /// `false` once the lease ended or the guard was lost. The event is not withheld then.
    #[must_use]
    pub fn record(&self, event: Record) -> bool {
        let signal = match event.signal {
            Some(GuardSignal::Escape) => ESCAPE,
            Some(GuardSignal::Human) => HUMAN,
            None => 0,
        };
        let down = if event.is_press { DOWN } else { 0 };
        let add = |word| (word & (ENDED | CLOSED) == 0).then_some(word | signal | down);
        self.word
            .try_update(Ordering::SeqCst, Ordering::SeqCst, add)
            .is_ok()
    }

    /// The next signal no earlier call answered. The guard goes on, or stays lost.
    pub fn take(&self) -> Option<GuardSignal> {
        let signal = strongest(self.word.load(Ordering::SeqCst))?;
        let bit = match signal {
            GuardSignal::Escape => ESCAPE,
            GuardSignal::Human => HUMAN,
        };
        // Only the session takes signals out, so the one that was seen is still there.
        self.word.fetch_and(!bit, Ordering::SeqCst);
        Some(signal)
    }

    /// Ends the lease: no event becomes a signal from here on. Answers the strongest one that no
    /// [`Self::take`] did.
    pub fn end(&self, until: Instant) -> Option<GuardSignal> {
        // Set once: a report belongs to one lease, which ends once.
        let _ = self.until.set(until);
        strongest(self.word.fetch_or(ENDED, Ordering::SeqCst))
    }

    /// The guard was lost, or its drain is over. A signal nobody read stays to be answered.
    pub fn close(&self) {
        self.word.fetch_or(CLOSED, Ordering::SeqCst);
    }

    /// The next lease's hooks are in: the end of this one's thread is no loss. A guard that was lost
    /// before has nothing to hand over.
    pub fn hand_over(&self) {
        let add = |word| (word & CLOSED == 0).then_some(word | TAKEN_OVER);
        let _ = self
            .word
            .try_update(Ordering::SeqCst, Ordering::SeqCst, add);
    }

    pub fn was_lost_in_the_handover(&self) -> bool {
        self.word.load(Ordering::SeqCst) & (TAKEN_OVER | CLOSED) == TAKEN_OVER | CLOSED
    }

    pub fn is_taken_over(&self) -> bool {
        self.has(TAKEN_OVER)
    }

    pub fn is_closed(&self) -> bool {
        self.has(CLOSED)
    }

    /// When the drain of an ended lease is over; `None` while the lease lives.
    pub fn draining(&self) -> Option<Instant> {
        self.has(ENDED).then(|| self.until.get().copied()).flatten()
    }

    fn is_any_down(&self, now: Instant) -> bool {
        self.has(DOWN) || self.earlier.iter().any(|drain| !drain.is_over(now))
    }

    /// Whether the hooks have nothing left to withhold.
    pub fn is_over(&self, now: Instant) -> bool {
        self.is_closed()
            || self
                .draining()
                .is_some_and(|until| now >= until || !self.is_any_down(now))
    }
}
