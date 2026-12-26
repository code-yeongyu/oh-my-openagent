//! A lease that begins while the last one still keeps a key from the apps.

use std::sync::mpsc::{Receiver, RecvTimeoutError};

use omo_computer_core::backend::input_guard::{GuardSignal, InputGuard};

use super::ending::{the_hooks_are_in, A_MOMENT, YIELD};
use super::kit::{
    guard, user_mouse, FakeServer, HookThread, ESCAPE, ESCAPE_UP, HOLD, KEY, KEY_UP, NEVER, OTHER,
    PATIENCE,
};
use crate::guard::event::{Held, RawEvent};
use crate::guard::judge::{Fate, Weighed, DRAIN_WITHIN};
use crate::guard::Win32InputGuard;
use Fate::{Pass, Withhold};

type Guard = Win32InputGuard<FakeServer>;

const LEFT: RawEvent = user_mouse(0x201);
const LEFT_UP: RawEvent = user_mouse(0x202);

/// `key` was withheld under a lease that ended just now, and is still down.
fn draining(key: RawEvent) -> (Guard, Receiver<HookThread>, HookThread) {
    let (mut guard, started) = guard(NEVER);
    guard.arm(HOLD).expect("arms");
    let mut thread = started.recv().expect("hooks");
    assert_eq!(thread.sees(key), Withhold);
    let _unread = guard.disarm();
    (guard, started, thread)
}

#[test]
fn a_key_of_the_last_lease_stays_withheld_and_ends_nothing_in_the_next() {
    for (key, key_up) in [(KEY, KEY_UP), (LEFT, LEFT_UP)] {
        let (mut guard, started, mut first) = draining(key);
        first.clock.pass(A_MOMENT);
        guard.arm(YIELD).expect("arms again");
        let mut second = started.recv().expect("hooks");
        first.wait_for_removal();
        first.beats = None;
        loop {
            match first.removed.recv_timeout(PATIENCE) {
                Ok(()) => {}
                Err(RecvTimeoutError::Disconnected) => break,
                Err(RecvTimeoutError::Timeout) => panic!("the watcher goes on"),
            }
        }
        second.clock.pass(DRAIN_WITHIN - A_MOMENT * 2);
        assert_eq!(second.sees(key), Withhold, "a repeat");
        assert_eq!(guard.poll(), Ok(None));
        assert_eq!(second.sees(key_up), Withhold);
        assert_eq!(guard.poll(), Ok(None));
        assert_eq!(second.sees(key), Withhold, "a press of its own");
        assert!(matches!(guard.poll(), Ok(Some(_))));
    }
}

/// The user's stop wins over one more approval.
#[test]
fn an_escape_held_across_the_next_arm_ends_that_lease_too() {
    for hold in [YIELD, HOLD] {
        let (mut guard, started, _first) = draining(ESCAPE);
        guard.arm(hold).expect("arms again");
        let mut second = started.recv().expect("hooks");
        second.clock.pass(A_MOMENT);
        assert_eq!(second.sees(ESCAPE), Withhold, "its next repeat");
        assert_eq!(guard.poll(), Ok(Some(GuardSignal::Escape)));
        assert_eq!(second.sees(ESCAPE), Withhold);
        assert_eq!(second.sees(ESCAPE_UP), Withhold, "no app saw the press");
        assert_eq!(guard.disarm(), None);
        second.wait_for_removal();
    }
}

/// The last hooks still judge the release as the next ones go in, so the next press is a new one.
#[test]
fn an_escape_that_comes_up_in_the_handover_is_heard_when_it_is_pressed_again() {
    let (mut guard, started, mut first) = draining(ESCAPE);
    guard.arm(YIELD).expect("arms again");
    let mut second = started.recv().expect("hooks");
    assert_eq!(first.sees(ESCAPE_UP), Withhold);
    assert_eq!(guard.poll(), Ok(None));
    assert_eq!(second.sees(ESCAPE), Withhold);
    assert_eq!(guard.poll(), Ok(Some(GuardSignal::Escape)));
    assert_eq!(second.sees(ESCAPE_UP), Withhold);
}

/// The lease ends between the judge's look at the repeat and its record. The Escape was kept from the
/// apps before, so this repeat is too.
#[test]
fn a_repeat_of_an_old_escape_that_is_too_late_for_the_next_lease_reaches_no_app() {
    let (mut guard, started, _first) = draining(ESCAPE);
    guard.arm(YIELD).expect("arms again");
    let mut second = started.recv().expect("hooks");
    let now = second.clock.now();
    let weighed = second.judge.weigh(ESCAPE, now);
    assert_eq!(guard.disarm(), None);
    assert_eq!(second.judge.settle(weighed, now), Withhold);
    assert_eq!(second.sees(ESCAPE), Withhold);
    assert_eq!(second.sees(ESCAPE_UP), Withhold);
}

#[test]
fn the_limit_counts_from_the_end_of_the_lease_that_withheld_the_press() {
    let (mut guard, started, first) = draining(KEY);
    first.clock.pass(DRAIN_WITHIN - A_MOMENT);
    guard.arm(YIELD).expect("arms again");
    let mut second = started.recv().expect("hooks");
    assert_eq!(second.sees(KEY), Withhold);
    // Neither the next lease nor its end gives it more time.
    assert_eq!(guard.disarm(), None);
    assert!(the_hooks_are_in(&second));
    second.clock.pass(A_MOMENT);
    assert_eq!(second.sees(KEY), Pass);
    second.beats();
    second.wait_for_removal();

    let (mut guard, started, first) = draining(KEY);
    guard.arm(YIELD).expect("arms again");
    let mut second = started.recv().expect("hooks");
    first.clock.pass(DRAIN_WITHIN - A_MOMENT);
    assert_eq!(second.sees(KEY), Withhold);
    assert_eq!(guard.poll(), Ok(None));
    first.clock.pass(A_MOMENT);
    assert_eq!(second.sees(KEY), Withhold, "a press of its own");
    assert_eq!(guard.poll(), Ok(Some(GuardSignal::Human)));
    assert_eq!(second.sees(KEY_UP), Withhold);
}

/// The lock screen or a window above this process gets the release, and no hook hears of it.
#[test]
fn an_escape_whose_release_nobody_saw_is_heard_again_past_the_limit() {
    let (mut guard, started, first) = draining(ESCAPE);
    first.clock.pass(A_MOMENT);
    guard.arm(YIELD).expect("arms again");
    let mut second = started.recv().expect("hooks");
    second.clock.pass(DRAIN_WITHIN * 15);
    assert_eq!(second.sees(ESCAPE), Withhold);
    assert_eq!(guard.poll(), Ok(Some(GuardSignal::Escape)));
    assert_eq!(second.sees(ESCAPE_UP), Withhold);
}

#[test]
fn a_key_of_the_next_lease_has_a_limit_of_its_own() {
    let (mut guard, started, _first) = draining(KEY);
    guard.arm(HOLD).expect("arms again");
    let mut second = started.recv().expect("hooks");
    assert_eq!(second.sees(OTHER), Withhold);
    second.clock.pass(DRAIN_WITHIN);
    assert_eq!(second.sees(KEY), Withhold, "a press of its own");
    assert_eq!(second.sees(OTHER), Withhold);
    assert_eq!(guard.disarm(), None);
    second.clock.pass(DRAIN_WITHIN - A_MOMENT);
    assert_eq!(second.sees(OTHER), Withhold);
    assert_eq!(second.sees(KEY), Withhold);
    second.clock.pass(A_MOMENT);
    assert_eq!((second.sees(KEY), second.sees(OTHER)), (Pass, Pass));
}

#[test]
fn each_key_of_three_leases_has_the_limit_of_its_own_lease() {
    let half = DRAIN_WITHIN / 2;
    let (mut guard, started, _first) = draining(KEY);
    guard.arm(HOLD).expect("arms again");
    let mut second = started.recv().expect("hooks");
    assert_eq!(second.sees(OTHER), Withhold);
    second.clock.pass(half);
    assert_eq!(guard.disarm(), None);
    guard.arm(YIELD).expect("arms a third time");
    let mut third = started.recv().expect("hooks");
    third.clock.pass(half);
    assert_eq!(third.sees(OTHER), Withhold);
    assert_eq!(guard.poll(), Ok(None));
    assert_eq!(third.sees(KEY), Withhold);
    assert_eq!(guard.poll(), Ok(Some(GuardSignal::Human)));
    third.clock.pass(half);
    assert_eq!(third.sees(OTHER), Pass, "the lease yielded to KEY long ago");
}

#[test]
fn a_drain_is_taken_over_as_often_as_a_lease_begins() {
    let (mut guard, started, first) = draining(KEY);
    let mut last = first;
    for _ in 0..3 {
        last.clock.pass(A_MOMENT);
        guard.arm(YIELD).expect("arms again");
        last = started.recv().expect("hooks");
        assert_eq!(last.sees(KEY), Withhold);
        assert_eq!(guard.disarm(), None);
    }
    assert_eq!(last.sees(KEY_UP), Withhold);
    last.beats();
    last.wait_for_removal();
}

/// The last hooks still judge the release as the next ones go in.
#[test]
fn a_key_that_comes_up_in_the_handover_is_up_for_the_next_lease() {
    let (mut guard, started, mut first) = draining(KEY);
    guard.arm(YIELD).expect("arms again");
    let mut second = started.recv().expect("hooks");
    assert_eq!(first.sees(KEY_UP), Withhold);
    assert_eq!(second.sees(KEY), Withhold);
    assert_eq!(guard.poll(), Ok(Some(GuardSignal::Human)));
}

#[test]
fn a_key_an_app_saw_go_down_comes_up_there_though_the_last_lease_withheld_it() {
    let (mut guard, started, _first) = draining(KEY);
    guard.arm(YIELD).expect("arms again");
    let mut second = started.recv().expect("hooks");
    second.judge.hold([Held::Key(0x50)]);
    assert_eq!(second.sees(KEY), Withhold, "a repeat");
    assert_eq!(second.sees(KEY_UP), Pass);
    assert_eq!(guard.poll(), Ok(None));
}

/// Windows gives up on a thread that is away and passes its events on.
#[test]
fn nothing_is_taken_over_from_hooks_whose_thread_was_away() {
    let (mut guard, started, mut first) = draining(KEY);
    guard.arm(YIELD).expect("arms again");
    let mut second = started.recv().expect("hooks");
    first.judge.wakes(first.clock.now());
    first.judge.wakes(first.clock.now() + NEVER * 2);
    assert_eq!(second.sees(KEY), Withhold);
    assert_eq!(guard.poll(), Ok(Some(GuardSignal::Human)));
    assert_eq!(second.sees(KEY_UP), Pass, "an app may have seen the press");
}

/// The whole process was held up. The session runs again before the hooks' thread and its watcher.
#[test]
fn nothing_is_taken_over_from_hooks_nobody_heard_of_for_too_long() {
    let (mut guard, started, first) = draining(KEY);
    // Real time for the watcher, so not a moment: it must not lose the next lease under load.
    guard.server.lost_after = Some(PATIENCE);
    first.clock.pass(PATIENCE * 2);
    guard.arm(YIELD).expect("arms again");
    let mut second = started.recv().expect("hooks");
    assert_eq!(second.sees(KEY), Withhold);
    assert_eq!(second.sees(KEY_UP), Pass, "an app may have seen the press");
}

/// The next hooks go in, and read which keys are down, before the last ones pass the press on.
#[test]
fn a_press_the_last_hooks_pass_in_the_handover_gets_its_release() {
    let pass_a_press: fn(&mut HookThread, &mut Guard) -> Weighed = |thread, guard| {
        let weighed = thread.judge.weigh(KEY, thread.clock.now());
        assert_eq!(guard.disarm(), None);
        weighed
    };
    let pass_a_repeat: fn(&mut HookThread, &mut Guard) -> Weighed = |thread, guard| {
        assert_eq!(thread.sees(KEY), Withhold);
        assert_eq!(guard.disarm(), None);
        thread.clock.pass(DRAIN_WITHIN);
        thread.judge.weigh(KEY, thread.clock.now())
    };
    for begin in [pass_a_press, pass_a_repeat] {
        let (mut guard, started) = guard(NEVER);
        guard.arm(HOLD).expect("arms");
        let mut first = started.recv().expect("hooks");
        let weighed = begin(&mut first, &mut guard);
        guard.arm(HOLD).expect("arms again");
        let mut second = started.recv().expect("hooks");
        assert_eq!(first.judge.settle(weighed, first.clock.now()), Pass);
        let _repeat = second.sees(KEY);
        assert_eq!(second.sees(KEY_UP), Pass);
        assert_eq!(second.sees(KEY), Withhold, "a press of its own");
        assert_eq!(second.sees(KEY_UP), Withhold);
    }
}

#[test]
fn a_press_the_last_hooks_never_answered_gets_its_release() {
    let (mut guard, started, mut first) = draining(KEY);
    assert_eq!(first.sees(KEY_UP), Withhold);
    let lost_in_flight = KEY;
    guard.arm(YIELD).expect("arms again");
    let mut second = started.recv().expect("hooks");
    first.judge.wakes(first.clock.now() + NEVER * 2);
    assert_eq!(second.sees(lost_in_flight), Withhold, "a repeat");
    assert_eq!(guard.poll(), Ok(Some(GuardSignal::Human)));
    assert_eq!(second.sees(KEY_UP), Pass);
}

/// The drain was over, and its watcher took the hooks out, while an event was still in flight.
#[test]
fn a_thread_is_watched_until_it_ends_and_not_only_while_its_hooks_are_in() {
    let (mut guard, started, mut first) = draining(KEY);
    assert_eq!(first.sees(KEY_UP), Withhold);
    first.beats();
    first.wait_for_removal();
    guard.arm(YIELD).expect("arms again");
    first.wait_for_removal();
    let mut second = started.recv().expect("hooks");
    let beats = first.beats.as_ref().expect("a running thread");
    for beat in [first.clock.now(), first.clock.now() + NEVER * 2] {
        beats.send(beat).expect("still watched");
    }
    first.wait_for_removal();
    assert_eq!(second.sees(KEY), Withhold, "a repeat");
    assert_eq!(second.sees(KEY_UP), Pass, "an app may have seen the press");
}

#[test]
fn a_lease_without_hooks_leaves_the_drain_to_the_last_ones() {
    let (mut guard, _started, mut first) = draining(KEY);
    guard.server.refuses = true;
    guard.arm(YIELD).expect_err("no hooks");
    assert!(the_hooks_are_in(&first));
    assert_eq!(first.sees(KEY_UP), Withhold);
}

#[test]
fn dropping_or_losing_the_next_lease_gives_the_key_back_too() {
    for is_lost in [false, true] {
        let (mut guard, started, _first) = draining(KEY);
        guard.arm(YIELD).expect("arms again");
        let mut second = started.recv().expect("hooks");
        if is_lost {
            second.beats = None;
        } else {
            drop(guard);
        }
        second.wait_for_removal();
        assert_eq!(second.sees(KEY), Pass);
    }
}

/// The user's Escape and the end of the lease each allow the same time, so a session that is slow to
/// end the lease keeps a held key from the apps for less than twice that.
#[test]
fn a_late_end_adds_its_own_limit_to_the_escapes() {
    let (mut guard, started) = guard(NEVER);
    guard.arm(HOLD).expect("arms");
    let mut thread = started.recv().expect("hooks");
    assert_eq!(thread.sees(KEY), Withhold);
    assert_eq!(thread.sees(ESCAPE), Withhold);
    thread.clock.pass(DRAIN_WITHIN - A_MOMENT);
    assert_eq!(thread.sees(KEY), Withhold);
    assert_eq!(guard.disarm(), Some(GuardSignal::Escape));
    thread.clock.pass(DRAIN_WITHIN - A_MOMENT);
    assert_eq!(thread.sees(KEY), Withhold);
    thread.clock.pass(A_MOMENT);
    assert_eq!(thread.sees(KEY), Pass);
    assert_eq!(thread.sees(KEY_UP), Pass);
}
