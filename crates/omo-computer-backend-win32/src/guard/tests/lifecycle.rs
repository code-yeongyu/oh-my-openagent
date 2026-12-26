//! Arming, polling and losing the guard, over hooks the test drives.

use std::sync::mpsc::{channel, TryRecvError};
use std::time::{Duration, Instant};

use omo_computer_core::backend::input_guard::{GuardSignal, InputGuard};
use omo_computer_core::error::Reason;

use super::kit::{guard, Clock, FakeServer, HookThread, ESCAPE, HOLD, KEY, NEVER};
use crate::guard::beat::wait_for_loss;
use crate::guard::judge::Fate;
use crate::guard::Win32InputGuard;

#[test]
fn a_lease_without_hooks_is_refused() {
    for (refuses, lost_after) in [(true, Some(NEVER)), (false, None)] {
        let (threads, started) = channel();
        let mut guard = Win32InputGuard::new(FakeServer {
            threads,
            refuses,
            lost_after,
            clock: Clock::default(),
        });
        let refused = guard.arm(HOLD).expect_err("no hooks");
        assert_eq!(refused.reason, Some(Reason::NoListener));
        assert!(guard.poll().is_err(), "nothing guards");
        assert!(started.try_recv().is_err(), "nothing was installed");
    }
}

#[test]
fn a_new_lease_starts_with_no_signal_and_hooks_of_its_own() {
    let (mut guard, started) = guard(NEVER);
    guard.arm(HOLD).expect("arms");
    let mut first = started.recv().expect("hooks");
    assert_eq!(first.sees(ESCAPE), Fate::Withhold);
    guard.arm(HOLD).expect("arms again");
    let mut second = started.recv().expect("hooks");
    assert_eq!(guard.poll(), Ok(None));
    first.wait_for_removal();
    assert_eq!(first.sees(KEY), Fate::Pass);
    assert_eq!(second.sees(KEY), Fate::Withhold);
}

#[test]
fn a_lost_beat_gives_the_input_back_with_no_poll_and_ends_the_lease() {
    type Lose = fn(&mut HookThread);
    let losses: [(&str, Duration, Lose); 3] = [
        ("stopped answering", Duration::from_millis(1), |_| {}),
        ("was away too long", NEVER, |thread| {
            thread.beats();
            let beats = thread.beats.as_ref().expect("beats");
            beats
                .send(thread.clock.now() + NEVER * 2)
                .expect("still watched");
        }),
        ("ended", NEVER, |thread| thread.beats = None),
    ];
    for (loss, lost_after, lose) in losses {
        let (mut guard, started) = guard(lost_after);
        guard.arm(HOLD).expect("arms");
        let mut thread = started.recv().expect("hooks");
        lose(&mut thread);
        thread.wait_for_removal();
        assert_eq!(thread.sees(KEY), Fate::Pass, "the thread {loss}");
        let lost = guard.poll().expect_err(loss);
        assert_eq!(lost.reason, Some(Reason::Deaf), "the thread {loss}");
        assert!(guard.poll().is_err(), "it stays lost: the thread {loss}");
    }
}

/// Windows may have dropped the hooks by the time their thread runs for the first time.
#[test]
fn a_thread_that_stalls_before_its_first_beat_is_lost() {
    let (mut guard, started) = guard(NEVER);
    guard.arm(HOLD).expect("arms");
    let mut thread = started.recv().expect("hooks");
    thread.clock.pass(NEVER * 2);
    assert_eq!(thread.sees(KEY), Fate::Pass);
    let lost = guard.poll().expect_err("lost");
    assert_eq!(lost.reason, Some(Reason::Deaf));
}

#[test]
fn an_escape_seen_before_the_loss_is_still_answered() {
    let (mut guard, started) = guard(NEVER);
    guard.arm(HOLD).expect("arms");
    let mut thread = started.recv().expect("hooks");
    assert_eq!(thread.sees(ESCAPE), Fate::Withhold);
    thread.beats = None;
    thread.wait_for_removal();
    assert_eq!(guard.poll(), Ok(Some(GuardSignal::Escape)));
    assert!(guard.poll().is_err());
}

#[test]
fn only_the_distance_between_two_beats_counts() {
    let start = Instant::now();
    let (beat, beats) = channel();
    for step in 0..20 {
        beat.send(start + NEVER * step).expect("open");
    }
    drop(beat);
    wait_for_loss(&beats, NEVER, |_| false);
    assert_eq!(
        beats.try_recv(),
        Err(TryRecvError::Disconnected),
        "all read"
    );
}
