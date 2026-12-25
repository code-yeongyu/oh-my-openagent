//! The end of a lease: what `disarm` answers, and what the hooks still keep from the apps after it.

use std::time::Duration;

use omo_computer_core::backend::input_guard::{GuardPolicy, GuardSignal, InputGuard};

use super::kit::{guard, HookThread, ESCAPE, ESCAPE_UP, HOLD, KEY, KEY_UP, NEVER, OTHER};
use crate::guard::event::{Held, RawEvent};
use crate::guard::judge::{Fate, DRAIN_WITHIN};
use Fate::{Pass, Withhold};

pub const YIELD: GuardPolicy = GuardPolicy {
    engine_tag: Some(7),
    hold: false,
};
const MOVE: RawEvent = RawEvent::Mouse {
    message: 0x200,
    data: 0,
    tag: 0,
};
pub const A_MOMENT: Duration = Duration::from_millis(1);

pub fn the_hooks_are_in(thread: &HookThread) -> bool {
    thread.removed.try_recv().is_err()
}

#[test]
fn an_escape_between_the_last_poll_and_the_end_is_answered_once() {
    let (mut guard, started) = guard(NEVER);
    guard.arm(HOLD).expect("arms");
    let mut thread = started.recv().expect("hooks");
    assert_eq!(guard.poll(), Ok(None));
    assert_eq!(thread.sees(ESCAPE), Withhold);
    assert_eq!(guard.disarm(), Some(GuardSignal::Escape));
    assert_eq!(guard.disarm(), None, "disarmed twice");
    assert!(guard.poll().is_err(), "nothing guards");
}

#[test]
fn a_guard_that_was_never_armed_has_nothing_to_answer() {
    assert_eq!(guard(NEVER).0.disarm(), None);
}

/// The hooks' thread judged the event and is held up before it can record it.
#[test]
fn an_event_in_flight_at_the_end_is_answered_or_passes() {
    for (policy, event) in [(HOLD, ESCAPE), (YIELD, KEY), (YIELD, MOVE), (HOLD, KEY)] {
        let (mut guard, started) = guard(NEVER);
        guard.arm(policy).expect("arms");
        let mut thread = started.recv().expect("hooks");
        let now = thread.clock.now();
        let in_flight = thread.judge.weigh(event, now);
        assert_eq!(guard.disarm(), None, "{event:?}");
        assert_eq!(thread.judge.settle(in_flight, now), Pass, "{event:?}");
        assert_eq!(thread.sees(KEY_UP), Pass, "the apps saw the press");
    }
}

/// The watcher took the hooks out while their thread was held up.
#[test]
fn an_event_in_flight_at_a_loss_passes() {
    let (mut guard, started) = guard(NEVER);
    guard.arm(YIELD).expect("arms");
    let mut thread = started.recv().expect("hooks");
    let now = thread.clock.now();
    let in_flight = thread.judge.weigh(ESCAPE, now);
    thread.beats = None;
    thread.wait_for_removal();
    assert_eq!(thread.judge.settle(in_flight, now), Pass);
    assert_eq!(guard.disarm(), None);
}

#[test]
fn an_escape_is_answered_before_the_key_that_came_first() {
    let (mut guard, started) = guard(NEVER);
    guard.arm(YIELD).expect("arms");
    let mut thread = started.recv().expect("hooks");
    assert_eq!(thread.sees(KEY), Withhold);
    assert_eq!(thread.sees(ESCAPE), Withhold);
    assert_eq!(guard.disarm(), Some(GuardSignal::Escape));
    guard.arm(YIELD).expect("arms again");
    let mut thread = started.recv().expect("hooks");
    assert_eq!(thread.sees(OTHER), Withhold);
    assert_eq!(guard.disarm(), Some(GuardSignal::Human));
}

#[test]
fn a_lost_guard_answers_what_nobody_read_and_else_nothing() {
    for (event, unread) in [(ESCAPE, Some(GuardSignal::Escape)), (KEY, None)] {
        let (mut guard, started) = guard(NEVER);
        guard.arm(HOLD).expect("arms");
        let mut thread = started.recv().expect("hooks");
        assert_eq!(thread.sees(event), Withhold);
        thread.beats = None;
        thread.wait_for_removal();
        assert_eq!(guard.disarm(), unread);
        assert_eq!(thread.sees(event), Pass, "nothing drains without hooks");
    }
}

#[test]
fn a_key_that_was_withheld_stays_so_until_it_is_up_and_nothing_else_does() {
    let (mut guard, started) = guard(NEVER);
    guard.arm(HOLD).expect("arms");
    let mut thread = started.recv().expect("hooks");
    assert_eq!(thread.sees(KEY), Withhold);
    assert_eq!(guard.disarm(), None);
    thread.clock.pass(DRAIN_WITHIN - A_MOMENT);
    thread.beats();
    for other in [OTHER, MOVE, ESCAPE, ESCAPE_UP] {
        assert_eq!(thread.sees(other), Pass, "{other:?}");
    }
    assert_eq!(thread.sees(KEY), Withhold, "a repeat");
    assert!(the_hooks_are_in(&thread));
    assert_eq!(thread.sees(KEY_UP), Withhold);
    assert_eq!(thread.sees(KEY), Pass, "a new press");
    thread.beats();
    thread.wait_for_removal();
}

#[test]
fn a_key_that_never_comes_up_is_the_users_past_the_limit() {
    let (mut guard, started) = guard(NEVER);
    guard.arm(HOLD).expect("arms");
    let mut thread = started.recv().expect("hooks");
    assert_eq!(thread.sees(KEY), Withhold);
    assert_eq!(guard.disarm(), None);
    thread.clock.pass(DRAIN_WITHIN);
    assert_eq!(thread.sees(KEY), Pass, "with the hooks still in");
    assert_eq!(thread.sees(KEY_UP), Pass);
    thread.beats();
    thread.wait_for_removal();

    // A keyboard that says nothing keeps the hooks in no longer.
    let (mut guard, started) = super::kit::guard(NEVER);
    guard.arm(HOLD).expect("arms");
    let mut thread = started.recv().expect("hooks");
    assert_eq!(thread.sees(KEY), Withhold);
    assert_eq!(guard.disarm(), None);
    thread.clock.pass(DRAIN_WITHIN);
    thread.beats();
    thread.wait_for_removal();
}

#[test]
fn a_drain_ends_with_the_thread_that_would_have_to_do_it() {
    let (mut guard, started) = guard(NEVER);
    guard.arm(HOLD).expect("arms");
    let mut thread = started.recv().expect("hooks");
    assert_eq!(thread.sees(KEY), Withhold);
    assert_eq!(guard.disarm(), None);
    thread.beats = None;
    thread.wait_for_removal();
    assert_eq!(thread.sees(KEY), Pass);
}

#[test]
fn without_a_key_down_the_hooks_go_with_the_lease() {
    let (mut guard, started) = guard(NEVER);
    guard.arm(HOLD).expect("arms");
    let mut thread = started.recv().expect("hooks");
    assert_eq!(thread.sees(KEY), Withhold);
    assert_eq!(thread.sees(KEY_UP), Withhold);
    assert_eq!(thread.sees(MOVE), Withhold);
    assert_eq!(guard.disarm(), None);
    let removed = thread.removed.try_recv();
    removed.expect("taken out before it returns");
}

#[test]
fn a_key_held_since_before_the_lease_comes_up_after_it() {
    let (mut guard, started) = guard(NEVER);
    guard.arm(HOLD).expect("arms");
    let mut thread = started.recv().expect("hooks");
    thread.judge.hold([Held::Key(0x50)]);
    assert_eq!(thread.sees(KEY), Withhold, "a repeat");
    assert_eq!(guard.disarm(), None);
    let removed = thread.removed.try_recv();
    removed.expect("nothing is left to withhold");
    assert_eq!(thread.sees(KEY_UP), Pass);
}

#[test]
fn dropping_the_guard_gives_everything_back_at_once() {
    for is_draining in [false, true] {
        let (mut guard, started) = guard(NEVER);
        guard.arm(HOLD).expect("arms");
        let mut thread = started.recv().expect("hooks");
        assert_eq!(thread.sees(KEY), Withhold);
        if is_draining {
            assert_eq!(guard.disarm(), None);
        }
        drop(guard);
        let removed = thread.removed.try_recv();
        removed.expect("taken out before it returns");
        assert_eq!(thread.sees(KEY), Pass);
        assert_eq!(thread.sees(KEY_UP), Pass);
    }
}
