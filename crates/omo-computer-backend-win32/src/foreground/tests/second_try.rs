//! The second try of a desktop switch the shell dropped, and what the steps tell of it.

use omo_computer_core::backend::foreground::Origin;

use super::kit::{Act, Fake, HOME, OTHER, TAG, TARGET};
use crate::foreground::desk::Pixel;
use crate::foreground::entry::{SecondTry, Skipped, Tried, TryEnd};
use crate::foreground::lease::Lease;

/// A lease about to enter a target on another desktop, whose first switch the shell drops.
fn dropped_entry() -> (Fake, Lease) {
    let mut desk = Fake::new();
    desk.app(TARGET).desktop = Some("two");
    desk.settle_ms = 500;
    desk.switched_at = Some(0);
    let mut lease = Lease::default();
    lease.set_tag(TAG);
    (desk, lease)
}

/// A lease that entered just now, so the shell drops the first switch of its restore.
fn dropped_restore() -> (Fake, Lease, Origin, Origin) {
    let (mut desk, mut lease) = dropped_entry();
    desk.switched_at = None;
    let origin = lease.origin(&mut desk).expect("the origin");
    lease.enter(&mut desk, &TARGET.id()).expect("enters");
    let observed = lease.origin(&mut desk).expect("the visit");
    desk.activations.clear();
    (desk, lease, observed, origin)
}

#[test]
fn the_shell_sees_the_front_handed_back_before_the_second_activation() {
    let (mut desk, mut lease) = dropped_entry();
    desk.unseen_ms = 50;
    let entry = lease.attempt(&mut desk, &TARGET.id());
    assert!(entry.end.is_ok(), "{:?}", entry.steps);
    assert_eq!((desk.front, desk.desktop), (Some(TARGET), "two"));
    let switched = SecondTry::Tried(Tried {
        hand_back_ms: Some(600),
        activated_ms: Some(650),
        end: TryEnd::Switched,
    });
    assert_eq!(entry.steps.second_try, switched);

    let (mut desk, mut lease, observed, origin) = dropped_restore();
    desk.unseen_ms = 50;
    let restored = lease.restore_attempt(&mut desk, &observed, &origin);
    assert_eq!(restored.end, Ok(origin), "{:?}", restored.steps);
    assert_eq!((desk.front, desk.desktop), (Some(HOME), "one"));
    assert_eq!(restored.steps.second_try, switched);
}

fn second_try(script: Act) -> SecondTry {
    let (mut desk, mut lease) = dropped_entry();
    script(&mut desk);
    lease.attempt(&mut desk, &TARGET.id()).steps.second_try
}

#[test]
fn a_second_try_that_is_left_out_says_why() {
    let cases: [(Act, SecondTry); 8] = [
        (|desk| desk.settle_ms = 0, SecondTry::NotNeeded),
        (
            |desk| desk.on_pause = Some(|desk| desk.front = Some(OTHER)),
            SecondTry::Skipped(Skipped::Front),
        ),
        (
            |desk| desk.on_pause = Some(|desk| desk.pointer = Some(Pixel { x: 5, y: 6 })),
            SecondTry::Skipped(Skipped::Pointer),
        ),
        (
            |desk| desk.on_pause = Some(|desk| desk.desktop = "three"),
            SecondTry::Skipped(Skipped::Desktop),
        ),
        (
            |desk| desk.on_pause = Some(Fake::types),
            SecondTry::Skipped(Skipped::UserInput),
        ),
        (
            |desk| desk.user_input = None,
            SecondTry::Skipped(Skipped::NobodyCanTell),
        ),
        (
            |desk| desk.on_pause = Some(|desk| desk.user_input = None),
            SecondTry::Skipped(Skipped::NobodyCanTell),
        ),
        (
            |desk| desk.pause_ms = 750,
            SecondTry::Skipped(Skipped::TooLittleTime),
        ),
    ];
    for (case, (script, expected)) in cases.into_iter().enumerate() {
        assert_eq!(second_try(script), expected, "case {case}");
    }
}

#[test]
fn a_second_try_says_how_far_it_came_and_how_it_ended() {
    let tried = |hand_back_ms, activated_ms, end| {
        SecondTry::Tried(Tried {
            hand_back_ms,
            activated_ms,
            end,
        })
    };
    let cases: [(Act, SecondTry); 8] = [
        (
            |desk| desk.settle_ms = 5_000,
            tried(Some(600), Some(650), TryEnd::NotSwitched),
        ),
        (
            |desk| desk.allows.extend([true, false]),
            tried(None, None, TryEnd::HandBackDenied),
        ),
        (
            |desk| desk.allows.extend([true, true, false]),
            tried(Some(600), Some(650), TryEnd::ActivationDenied),
        ),
        (
            |desk| desk.on_later_claim(2, Fake::types),
            tried(None, None, TryEnd::UserInput),
        ),
        (
            |desk| desk.on_later_claim(3, Fake::types),
            tried(Some(600), None, TryEnd::UserInput),
        ),
        (
            |desk| desk.on_later_claim(2, |desk| desk.front = Some(OTHER)),
            tried(None, None, TryEnd::Overtaken),
        ),
        (
            |desk| desk.on_later_claim(3, |desk| desk.front = Some(OTHER)),
            tried(Some(600), None, TryEnd::Overtaken),
        ),
        (
            |desk| desk.front_ms = 240,
            tried(Some(840), None, TryEnd::TooLittleTime),
        ),
    ];
    for (case, (script, expected)) in cases.into_iter().enumerate() {
        assert_eq!(second_try(script), expected, "case {case}");
    }
}

/// The front is with the window it came from, and the shell is given time to see it there.
#[test]
fn a_key_during_the_pause_ends_it_at_once() {
    let (mut desk, mut lease, observed, origin) = dropped_restore();
    // The user types at the first pause after the hand-back landed.
    desk.on_later_claim(2, |desk| desk.on_pause = Some(Fake::types));
    let restored = lease.restore_attempt(&mut desk, &observed, &origin);
    let stopped = SecondTry::Tried(Tried {
        hand_back_ms: Some(600),
        activated_ms: None,
        end: TryEnd::UserInput,
    });
    assert_eq!(restored.steps.second_try, stopped);
    assert_eq!(restored.steps.desktop_ms, Some(610));
    assert_eq!(desk.activations, [HOME, TARGET]);
    assert_eq!((desk.front, desk.desktop), (Some(TARGET), "two"));
}
