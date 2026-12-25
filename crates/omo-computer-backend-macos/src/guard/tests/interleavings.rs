//! [`Report`] under every interleaving of the tap's thread, the session and another closer, and the
//! judge that fills the sets of held keys against the end of its lease and a second judge. Loom runs it,
//! and no normal test job does:
//!
//! ```sh
//! RUSTFLAGS="--cfg loom" cargo test --release --locked -p omo-computer-backend-macos --lib interleavings
//! ```
//!
//! Loom switches threads only at its own atomics. `Report::ended` is a std `OnceLock` that Loom does
//! not see: its closure touches no atomic of Loom, so setting it is one step with the operation
//! before it. No signal is decided by it, and nothing is claimed about it here.

use std::time::Instant;

use loom::sync::atomic::{fence, Ordering};
use loom::sync::Arc;
use loom::thread;
use omo_computer_core::backend::input_guard::GuardSignal::{self, Escape, Human};

use super::kit::{key, policy, repeat, A, KEY_DOWN, KEY_UP};
use crate::guard::event::Held;
use crate::guard::held::Source;
use crate::guard::report::Report;
use crate::guard::watch::{Fate, Step, Watch};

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

type Shared = std::sync::Arc<Report>;

fn judge(report: &Shared, hold: bool) -> Watch {
    Watch::new(
        policy(hold),
        Shared::clone(report),
        std::sync::Arc::default(),
    )
}

/// The end of a lease as the session makes it; answers its signal and whether it found a key held.
fn disarm(report: &Report, now: Instant) -> (Option<GuardSignal>, bool) {
    report.held().own().close(now);
    let signal = report.close();
    fence(Ordering::SeqCst);
    (signal, !report.held().is_over(now))
}

fn has(report: &Report) -> bool {
    report.held().own().contains(Source::User, Held::Key(A))
}

fn check_press(hold: bool) {
    let now = Instant::now();
    loom::model(move || {
        let report = Shared::default();
        let mut tap = judge(&report, hold);
        // Under hold the judge only reads the word. That the end then sees the key, or the judge the
        // end, is what `SeqCst` gives the two of them; Loom takes it for less and needs it spelled out.
        tap.hook = Some(Box::new(|step, _| {
            if step == Step::AfterInsert {
                fence(Ordering::SeqCst);
            }
        }));
        let pressed = thread::spawn(move || tap.on_event(key(KEY_DOWN, A), now));
        let (signal, is_held) = disarm(&report, now);
        match pressed.join().expect("the tap") {
            Fate::Withhold => {
                assert!(is_held, "the end missed a key no app saw");
                assert_eq!(signal, (!hold).then_some(Human));
            }
            Fate::Pass => {
                assert!(!has(&report), "a key the apps saw is held");
                assert_eq!(signal, None, "answered and passed");
            }
        }
    });
}

#[test]
fn a_press_is_in_the_drain_or_reaches_the_apps() {
    check_press(false);
}

#[test]
fn a_press_the_policy_drops_is_in_the_drain_or_reaches_the_apps() {
    check_press(true);
}

#[test]
fn a_repeat_at_the_end_of_its_lease_stays_withheld_and_held() {
    let now = Instant::now();
    loom::model(move || {
        let report = Shared::default();
        let mut tap = judge(&report, false);
        assert_eq!(tap.on_event(key(KEY_DOWN, A), now), Fate::Withhold);
        let repeated = thread::spawn(move || tap.on_event(repeat(A), now));
        let (signal, is_held) = disarm(&report, now);
        assert_eq!(repeated.join().expect("the tap"), Fate::Withhold);
        assert_eq!((signal, is_held), (Some(Human), true));
        assert!(has(&report), "it left the drain");
    });
}

/// The last lease's tap still judges the key coming up while the next one's judges it going down again
/// and the next lease ends.
#[test]
fn a_key_that_comes_up_at_the_last_judge_is_not_lost_to_the_next() {
    let now = Instant::now();
    loom::model(move || {
        let last = Shared::default();
        let mut last_tap = judge(&last, false);
        assert_eq!(last_tap.on_event(key(KEY_DOWN, A), now), Fate::Withhold);
        assert_eq!(disarm(&last, now), (Some(Human), true));
        let next = Shared::new(Report::taking_over(&last, now));
        let mut next_tap = judge(&next, false);

        let released = thread::spawn(move || last_tap.on_event(key(KEY_UP, A), now));
        let pressed = thread::spawn(move || next_tap.on_event(key(KEY_DOWN, A), now));
        let (signal, is_held) = disarm(&next, now);
        let _in_flight = released.join().expect("the last tap");
        let is_withheld = pressed.join().expect("the next tap") == Fate::Withhold;
        assert_eq!(is_withheld, has(&next), "the drain has what was withheld");
        assert_eq!(is_withheld, signal == Some(Human));
        assert!(!is_withheld || is_held, "the end missed a key no app saw");
        assert!(!has(&last), "it came up");
    });
}

/// A repeat still at the last lease's tap does not put a key back that came up at the next one's.
#[test]
fn a_key_that_came_up_stays_out_of_the_shared_drain() {
    let now = Instant::now();
    loom::model(move || {
        let last = Shared::default();
        let mut last_tap = judge(&last, false);
        assert_eq!(last_tap.on_event(key(KEY_DOWN, A), now), Fate::Withhold);
        disarm(&last, now);
        let next = Shared::new(Report::taking_over(&last, now));
        let mut next_tap = judge(&next, false);

        let repeated = thread::spawn(move || last_tap.on_event(repeat(A), now));
        assert_eq!(next_tap.on_event(key(KEY_UP, A), now), Fate::Withhold);
        let _in_flight = repeated.join().expect("the last tap");
        assert!(next.held().is_over(now), "a key nobody holds is held");
        assert_eq!(next.take(), None);
    });
}
