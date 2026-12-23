use omo_computer_core::backend::Refusal;
use omo_computer_core::error::{EngineCode, Reason};

use super::kit::{Act, Fake, DIALOG, HOME, HOME_PID, OTHER, TAG, TARGET, TARGET_PID};
use crate::foreground::desk::Window;
use crate::foreground::entry::{NoDesktop, Refused, Steps};
use crate::foreground::input::Packet;
use crate::foreground::lease::{Lease, ALL_DISPLAYS};

const DENIED: Refusal = Refusal::new(EngineCode::InputFailed, Reason::ActivationRefused);
const NO_WAY_BACK: Refusal = Refusal::bare(EngineCode::SpaceUnsupported);

fn lease() -> Lease {
    let mut lease = Lease::default();
    lease.set_tag(TAG);
    lease
}

fn refused(desk: &mut Fake) -> Refusal {
    lease()
        .enter(desk, &TARGET.id())
        .err()
        .expect("the entry is refused")
}

#[test]
fn entering_claims_the_foreground_with_tagged_input_that_moves_nothing() {
    let mut desk = Fake::new();
    let lease = lease();
    let before = lease.origin(&mut desk).expect("the origin");
    let visit = lease.enter(&mut desk, &TARGET.id()).expect("enters");
    let after = lease.origin(&mut desk).expect("the visit");
    assert_eq!(desk.sent, [(Packet::Blank, TAG)]);
    assert_eq!(
        (after.front_window, after.key_pid),
        (Some(TARGET.id()), Some(TARGET_PID))
    );
    assert_eq!(
        (after.pointer, after.spaces),
        (before.pointer, before.spaces)
    );
    let here = Some((ALL_DISPLAYS.to_owned(), "one".to_owned()));
    assert_eq!((visit.pid, visit.space), (TARGET_PID, here));
}

#[test]
fn an_origin_names_the_window_its_process_the_pointer_and_the_desktop() {
    let mut desk = Fake::new();
    // A front window of no desktop still leaves the current one readable from the others.
    desk.app(HOME).desktop = None;
    let origin = lease().origin(&mut desk).expect("the origin");
    assert_eq!(origin.front_window, Some(HOME.id()));
    assert_eq!(origin.key_pid, Some(HOME_PID));
    assert_eq!(origin.pointer, Some(super::kit::point(640.0, 400.0)));
    assert_eq!(
        origin.spaces.into_iter().collect::<Vec<_>>(),
        [(ALL_DISPLAYS.to_owned(), "one".to_owned())]
    );
}

#[test]
fn an_origin_nobody_can_read_is_an_inactive_session() {
    let mut desk = Fake::new();
    desk.pointer = None;
    assert_eq!(
        lease().origin(&mut desk),
        Err(Refusal::new(
            EngineCode::SessionInactive,
            Reason::SessionDeactivated
        ))
    );
}

#[test]
fn an_engine_without_a_tag_sends_nothing_to_claim_the_foreground() {
    let mut desk = Fake::new();
    let denied = Lease::default().enter(&mut desk, &TARGET.id()).err();
    assert_eq!(denied, Some(DENIED));
    assert_eq!((desk.sent, desk.front), (vec![], Some(HOME)));
}

#[test]
fn a_window_that_cannot_be_leased_is_refused_before_anything_is_sent() {
    let cases: [(Act, Refusal); 4] = [
        (
            |desk| desk.apps.retain(|id, _| *id != TARGET.0),
            Refusal::bare(EngineCode::WindowNotFound),
        ),
        (|desk| desk.app(TARGET).minimized = true, DENIED),
        (|desk| desk.blind = true, NO_WAY_BACK),
        (
            // The visit would leave a desktop no window leads back to.
            |desk| {
                desk.app(TARGET).desktop = Some("two");
                desk.app(HOME).desktop = None;
            },
            NO_WAY_BACK,
        ),
    ];
    for (script, expected) in cases {
        let mut desk = Fake::new();
        script(&mut desk);
        assert_eq!(refused(&mut desk), expected);
        assert_eq!((desk.sent, desk.activations), (vec![], vec![]));
    }
    assert_eq!(
        lease().enter(&mut Fake::new(), "not a window").err(),
        Some(Refusal::bare(EngineCode::WindowNotFound))
    );
}

#[test]
fn entering_another_desktop_waits_until_it_is_current() {
    let mut desk = Fake::new();
    desk.app(TARGET).desktop = Some("two");
    let lease = lease();
    let visit = lease.enter(&mut desk, &TARGET.id()).expect("enters");
    assert_eq!(desk.desktop, "two");
    assert_eq!(
        visit.space,
        Some((ALL_DISPLAYS.to_owned(), "two".to_owned()))
    );
}

#[test]
fn an_entry_without_a_desktop_says_which_way_it_lacked_one_under_one_answer() {
    let not_begun = Steps::default();
    let cases: [(Act, NoDesktop, Steps); 3] = [
        (|desk| desk.blind = true, NoDesktop::Unknown, not_begun),
        (
            |desk| {
                desk.app(TARGET).desktop = Some("two");
                desk.app(HOME).desktop = None;
            },
            NoDesktop::NoWayBack,
            not_begun,
        ),
        (
            |desk| {
                desk.app(TARGET).desktop = Some("two");
                desk.switch_ms = 60_000;
            },
            NoDesktop::NotCurrent {
                current: Some("one".to_owned()),
                front: Some(TARGET),
            },
            Steps {
                front_ms: Some(0),
                desktop_ms: Some(1_000),
            },
        ),
    ];
    for (script, expected, steps) in cases {
        let mut desk = Fake::new();
        script(&mut desk);
        let entry = lease().attempt(&mut desk, &TARGET.id());
        let why = entry.end.err().expect("the entry is refused");
        assert_eq!(why, Refused::NoDesktop(expected));
        assert_eq!(entry.steps, steps);
        assert_eq!(Refusal::from(why), NO_WAY_BACK);
    }
}

#[test]
fn an_entry_tells_how_long_each_step_took() {
    let mut desk = Fake::new();
    desk.app(TARGET).desktop = Some("two");
    let entry = lease().attempt(&mut desk, &TARGET.id());
    assert!(entry.end.is_ok());
    let switched = Steps {
        front_ms: Some(0),
        desktop_ms: Some(desk.switch_ms),
    };
    assert_eq!(entry.steps, switched);

    let mut stalled = Fake::new();
    stalled.stalls = true;
    let entry = lease().attempt(&mut stalled, &TARGET.id());
    assert_eq!(entry.end.err(), Some(Refused::Other(DENIED)));
    let gave_up = Steps {
        front_ms: Some(250),
        desktop_ms: None,
    };
    assert_eq!(entry.steps, gave_up);
}

#[test]
fn an_entry_that_only_half_lands_gives_the_front_back() {
    let mut late = Fake::new();
    late.app(TARGET).desktop = Some("two");
    late.switch_ms = 60_000;
    assert_eq!(refused(&mut late), NO_WAY_BACK);
    assert_eq!(late.front, Some(HOME));

    let mut dialog = Fake::new();
    dialog.raises = DIALOG;
    assert_eq!(refused(&mut dialog), DENIED);
    assert_eq!(dialog.front, Some(HOME));
}

#[test]
fn an_entry_that_leaves_nothing_in_front_gives_the_front_back() {
    let mut desk = Fake::new();
    desk.stalls = true;
    assert_eq!(refused(&mut desk), DENIED);
    assert_eq!(desk.front, Some(HOME));
}

#[test]
fn a_moment_with_nothing_in_front_is_not_the_user_stepping_in() {
    let mut desk = Fake::new();
    desk.on_claim = Some(|desk| desk.front = None);
    lease().enter(&mut desk, &TARGET.id()).expect("enters");
    assert_eq!(desk.front, Some(TARGET));
}

#[test]
fn a_window_the_user_brings_up_during_the_entry_keeps_the_front() {
    let mut desk = Fake::new();
    desk.on_claim = Some(|desk| desk.front = Some(OTHER));
    assert_eq!(
        refused(&mut desk),
        Refusal::bare(EngineCode::UserIntervened)
    );
    assert_eq!((desk.front, desk.activations), (Some(OTHER), vec![]));
}

#[test]
fn a_user_whose_window_closed_again_still_stepped_in() {
    let mut desk = Fake::new();
    desk.on_claim = Some(|desk| desk.front = Some(OTHER));
    desk.vanishes = Some(OTHER);
    assert_eq!(
        refused(&mut desk),
        Refusal::bare(EngineCode::UserIntervened)
    );
    assert_eq!(desk.activations, vec![]);
}

#[test]
fn a_window_already_in_front_is_entered_without_input() {
    let mut desk = Fake::new();
    desk.front = Some(TARGET);
    lease().enter(&mut desk, &TARGET.id()).expect("enters");
    assert_eq!((desk.sent, desk.activations), (vec![], vec![]));
}

#[test]
fn a_window_id_is_its_handle_in_decimal() {
    assert_eq!(Window::parse(&HOME.id()), Some(HOME));
    assert_eq!(Window::parse("0x64"), None);
}
