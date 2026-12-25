//! [`Report`] under every interleaving of the tap's thread, the session and another closer. Loom runs
//! it, and no normal test job does:
//!
//! ```sh
//! RUSTFLAGS="--cfg loom" cargo test --release --locked -p omo-computer-backend-macos --lib interleavings
//! ```
//!
//! Loom switches threads only at its own atomics. `Report::ended` is a std `OnceLock` that Loom does
//! not see: its closure touches no atomic of Loom, so setting it is one step with the operation
//! before it. No signal is decided by it, and nothing is claimed about it here.

use std::time::Instant;

use loom::sync::Arc;
use loom::thread;
use omo_computer_core::backend::input_guard::GuardSignal::{self, Escape, Human};

use crate::guard::report::Report;

/// Records `signals` in turn; answers which of them the report took.
fn tap(report: &Report, signals: [GuardSignal; 2], now: Instant) -> [bool; 2] {
    let mut is_closed = false;
    signals.map(|signal| {
        let is_recorded = report.record(signal, now);
        assert!(!(is_closed && is_recorded), "recorded after the close");
        is_closed = report.is_closed();
        assert!(is_recorded || is_closed, "refused by an open report");
        is_recorded
    })
}

fn check(signals: [GuardSignal; 2]) {
    let now = Instant::now();
    loom::model(move || {
        let report = Arc::new(Report::default());
        let tapped = {
            let report = Arc::clone(&report);
            thread::spawn(move || tap(&report, signals, now))
        };
        let other = {
            let report = Arc::clone(&report);
            thread::spawn(move || {
                report.lose(now);
                assert!(!report.record(Human, now), "recorded after the loss");
                report.close()
            })
        };
        let session = [report.take(), report.close()];
        assert!(!report.record(Human, now), "recorded after the close");

        let recorded = tapped.join().expect("the tap");
        let other = other.join().expect("the other closer");
        assert_eq!(report.take(), None, "a signal outlived the close");

        let was_recorded = |signal| {
            signals
                .into_iter()
                .zip(recorded)
                .any(|(s, r)| s == signal && r)
        };
        let answers = |signal| {
            let all = session.into_iter().chain([other]).flatten();
            all.filter(|answer| *answer == signal).count()
        };
        assert_eq!(answers(Escape), usize::from(was_recorded(Escape)), "Escape");
        // One close may answer both: then Escape stands for the key beside it.
        assert!(answers(Human) <= usize::from(was_recorded(Human)), "Human");
        assert!(
            answers(Human) == 1 || !was_recorded(Human) || was_recorded(Escape),
            "a key was lost"
        );
        if signals == [Escape, Human] {
            // Whoever sees the key sees the Escape before it.
            assert_ne!(session, [Some(Human), Some(Escape)], "the key came first");
        }
    });
}

#[test]
fn an_escape_before_another_key_is_answered_once_and_first() {
    check([Escape, Human]);
}

#[test]
fn an_escape_after_another_key_is_answered_once() {
    check([Human, Escape]);
}
