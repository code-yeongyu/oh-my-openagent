//! What the tap's thread saw and the session has not read. No lock: neither side waits.
//!
//! The signals and the closed flag share one atomic word. The judge records a signal with a
//! compare-and-swap that fails once the word is closed; [`Report::close`] closes and takes the
//! unread signal in one swap. An input whose record fails came after the lease ended and passes
//! instead of being withheld. Another closer sets the closed flag but keeps an unread signal; only
//! [`Report::take`] and [`Report::close`] consume it.

#[cfg(all(test, loom))]
use loom::sync::atomic::{AtomicBool, AtomicU8, Ordering};
#[cfg(not(all(test, loom)))]
use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use omo_computer_core::backend::input_guard::GuardSignal;

use super::click::LastClick;
use super::held::Withheld;

/// How long the guard keeps withholding after the input that ended the lease, so that what the
/// user types next does not land in the lease's window. A session still busy then has lost its say.
const RESTORE_WITHIN: Duration = Duration::from_millis(500);

const HUMAN: u8 = 0b001;
const ESCAPE: u8 = 0b010;
const CLOSED: u8 = 0b100;

#[derive(Debug, Default)]
pub struct Report {
    state: AtomicU8,
    lost: AtomicBool,
    /// The first input, or loss, that ends the lease.
    ended: OnceLock<Instant>,
    /// The presses no app saw.
    held: Withheld,
    click: LastClick,
}

impl Report {
    /// The report of a new lease that goes on with what `last` still withholds.
    pub fn taking_over(last: &Self, now: Instant) -> Self {
        Self {
            held: Withheld::taking_over(&last.held, now),
            ..Self::default()
        }
    }

    /// Records `signal` if the guard still judges; `false` once the guard closed.
    pub fn record(&self, signal: GuardSignal, now: Instant) -> bool {
        let bit = match signal {
            GuardSignal::Escape => ESCAPE,
            GuardSignal::Human => HUMAN,
        };
        loop {
            let state = self.state.load(Ordering::SeqCst);
            if state & CLOSED != 0 {
                return false;
            }
            if self
                .state
                .compare_exchange_weak(state, state | bit, Ordering::SeqCst, Ordering::SeqCst)
                .is_ok()
            {
                self.ended.get_or_init(|| now);
                return true;
            }
        }
    }

    /// Closes the guard and answers the strongest unread signal in one swap: Escape before Human.
    pub fn close(&self) -> Option<GuardSignal> {
        signal_of(self.state.swap(CLOSED, Ordering::SeqCst))
    }

    /// The guard was lost or another end closed it: no input is withheld from here on, and an
    /// unread signal stays for [`Report::close`] to answer.
    pub fn lose(&self, now: Instant) {
        self.lost.store(true, Ordering::SeqCst);
        self.state.fetch_or(CLOSED, Ordering::SeqCst);
        self.held.own().close(now);
        self.ended.get_or_init(|| now);
    }

    /// Stays set after the session took the signal: the return is still under way then.
    pub fn ended_at(&self) -> Option<Instant> {
        self.ended.get().copied()
    }

    /// An Escape is answered before a key that came earlier. The closed flag stays.
    pub fn take(&self) -> Option<GuardSignal> {
        loop {
            let state = self.state.load(Ordering::SeqCst);
            let bit = match (state & ESCAPE != 0, state & HUMAN != 0) {
                (true, _) => ESCAPE,
                (false, true) => HUMAN,
                (false, false) => return None,
            };
            if self
                .state
                .compare_exchange_weak(state, state & !bit, Ordering::SeqCst, Ordering::SeqCst)
                .is_ok()
            {
                return signal_of(bit);
            }
        }
    }

    /// Whether the user's input passes again although the lease that he ended is still armed.
    pub fn is_input_back(&self, now: Instant) -> bool {
        self.ended_at()
            .is_some_and(|ended| now.duration_since(ended) >= RESTORE_WITHIN)
    }

    pub const fn click(&self) -> &LastClick {
        &self.click
    }

    pub fn is_lost(&self) -> bool {
        self.lost.load(Ordering::SeqCst)
    }

    pub fn is_closed(&self) -> bool {
        self.state.load(Ordering::SeqCst) & CLOSED != 0
    }

    pub const fn held(&self) -> &Withheld {
        &self.held
    }
}

const fn signal_of(state: u8) -> Option<GuardSignal> {
    if state & ESCAPE != 0 {
        Some(GuardSignal::Escape)
    } else if state & HUMAN != 0 {
        Some(GuardSignal::Human)
    } else {
        None
    }
}
