//! The last lease's judge, the next one's and the end of the lease, stopped between any two steps.

use omo_computer_core::backend::input_guard::InputGuard;

use super::ending::{the_hooks_are_in, A_MOMENT};
use super::kit::{guard, HookThread, HOLD, KEY, KEY_UP, NEVER, OTHER};
use crate::guard::event::RawEvent;
use crate::guard::judge::{Fate, Put, DRAIN_WITHIN};
use Fate::{Pass, Withhold};

/// The key is among the withheld ones, its press not recorded yet.
fn put(thread: &mut HookThread) -> Put {
    let weighed = thread.judge.weigh(KEY, thread.clock.now());
    thread.judge.put(weighed)
}

fn conclude(thread: &mut HookThread, press: Put) -> Fate {
    thread.judge.conclude(press, thread.clock.now())
}

#[test]
fn a_lease_that_ends_between_the_key_and_its_record_withholds_neither() {
    let (mut guard, started) = guard(NEVER);
    guard.arm(HOLD).expect("arms");
    let mut thread = started.recv().expect("hooks");
    let press = put(&mut thread);
    assert_eq!(guard.disarm(), None);
    assert_eq!(conclude(&mut thread, press), Pass);
    assert_eq!(thread.sees(KEY), Pass, "an app saw it go down");
    assert_eq!(thread.sees(KEY_UP), Pass);
    thread.beats();
    thread.wait_for_removal();
}

/// Another thread takes the hooks out while the press is judged. The input goes back at once.
#[test]
fn a_guard_that_goes_away_during_a_press_withholds_neither_it_nor_its_release() {
    // A drop or a lost thread, while the lease lives and while its drain does.
    for (is_lost, is_ended) in [(false, false), (false, true), (true, false), (true, true)] {
        for is_repeat in [false, true] {
            let (mut guard, started) = guard(NEVER);
            guard.arm(HOLD).expect("arms");
            let mut thread = started.recv().expect("hooks");
            if is_repeat {
                assert_eq!(thread.sees(KEY), Withhold);
            }
            let press = put(&mut thread);
            if is_ended {
                assert_eq!(guard.disarm(), None);
            }
            if is_lost {
                thread.beats = None;
            } else {
                drop(guard);
            }
            thread.wait_for_removal();
            assert_eq!(conclude(&mut thread, press), Pass);
            assert_eq!(thread.sees(KEY_UP), Pass);
        }
    }
}

#[test]
fn a_lease_that_ends_right_after_the_record_finds_the_key() {
    let (mut guard, started) = guard(NEVER);
    guard.arm(HOLD).expect("arms");
    let mut thread = started.recv().expect("hooks");
    let press = put(&mut thread);
    assert_eq!(conclude(&mut thread, press), Withhold);
    assert_eq!(guard.disarm(), None);
    assert!(the_hooks_are_in(&thread));
    assert_eq!(thread.sees(KEY_UP), Withhold);
}

#[test]
fn a_repeat_no_record_took_leaves_its_key_withheld() {
    let (mut guard, started) = guard(NEVER);
    guard.arm(HOLD).expect("arms");
    let mut thread = started.recv().expect("hooks");
    assert_eq!(thread.sees(KEY), Withhold);
    let repeat = put(&mut thread);
    assert_eq!(guard.disarm(), None);
    assert_eq!(conclude(&mut thread, repeat), Withhold);
    thread.clock.pass(DRAIN_WITHIN - A_MOMENT);
    assert_eq!(thread.sees(KEY_UP), Withhold);
}

/// The next judge takes the last other key out while this one is on its way in or is there.
#[test]
fn a_key_the_next_judge_lets_go_of_does_not_take_another_one_along() {
    let other_up = RawEvent::Key {
        code: 0x51,
        up: true,
        tag: 0,
    };
    for is_recorded in [false, true] {
        let (mut guard, started) = guard(NEVER);
        guard.arm(HOLD).expect("arms");
        let mut first = started.recv().expect("hooks");
        assert_eq!(first.sees(OTHER), Withhold);
        let press = put(&mut first);
        if is_recorded {
            assert_eq!(conclude(&mut first, press), Withhold);
        }
        assert_eq!(guard.disarm(), None);
        guard.arm(HOLD).expect("arms again");
        let mut second = started.recv().expect("hooks");
        assert_eq!(second.sees(other_up), Withhold);
        if is_recorded {
            assert_eq!(second.sees(KEY), Withhold, "a repeat");
            assert_eq!(guard.disarm(), None);
            assert!(the_hooks_are_in(&second));
            assert_eq!(second.sees(KEY_UP), Withhold);
        } else {
            assert_eq!(conclude(&mut first, press), Pass);
            assert_eq!(second.sees(KEY_UP), Pass);
        }
    }
}
