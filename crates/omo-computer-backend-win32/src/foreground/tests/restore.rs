use omo_computer_core::backend::foreground::Origin;
use omo_computer_core::backend::InputEvent;
use omo_computer_core::params::Button;

use super::kit::{point, tagged, Fake, HOME, OTHER, TAG, TARGET};
use crate::foreground::desk::{Desk, Pixel};
use crate::foreground::entry::{SecondTry, Steps, Tried, TryEnd};
use crate::foreground::input::{self, Packet};
use crate::foreground::lease::Lease;

const ORIGIN: Pixel = Pixel { x: 640, y: 400 };

/// A lease that entered the target and put the pointer in it, with the origin to go back to.
fn visited(desk: &mut Fake) -> (Lease, Origin) {
    let mut lease = Lease::default();
    lease.set_tag(TAG);
    let origin = lease.origin(desk).expect("the origin");
    lease.enter(desk, &TARGET.id()).expect("enters");
    lease
        .post(desk, &tagged(InputEvent::PointerMove(point(90.0, 80.0))))
        .expect("moves");
    desk.sent.clear();
    desk.activations.clear();
    (lease, origin)
}

/// What the session asks for: back to the origin wherever the user left the lease's own state.
fn restored(lease: &mut Lease, desk: &mut Fake, origin: &Origin) -> Origin {
    let observed = lease.origin(desk).expect("the lease");
    lease.restore(desk, &observed, origin).expect("a read-back")
}

#[test]
fn the_window_and_the_pointer_go_back_with_tagged_input() {
    let mut desk = Fake::new();
    let (mut lease, origin) = visited(&mut desk);
    assert_eq!(restored(&mut lease, &mut desk, &origin), origin);
    assert_eq!((desk.front, desk.pointer), (Some(HOME), Some(ORIGIN)));
    assert!(desk.sent.iter().all(|(_, tag)| *tag == TAG));
}

#[test]
fn another_desktop_goes_back_with_the_window_that_leads_there() {
    let mut desk = Fake::new();
    desk.app(TARGET).desktop = Some("two");
    let (mut lease, origin) = visited(&mut desk);
    assert_eq!(desk.desktop, "two");
    assert_eq!(restored(&mut lease, &mut desk, &origin), origin);
    assert_eq!((desk.front, desk.desktop), (Some(HOME), "one"));
}

#[test]
fn a_front_window_the_user_chose_is_left_alone() {
    // Before the restore, and between its check and its claim.
    let mut desk = Fake::new();
    let (mut lease, origin) = visited(&mut desk);
    let observed = lease.origin(&mut desk).expect("the lease");
    desk.front = Some(OTHER);
    let after = lease.restore(&mut desk, &observed, &origin).expect("read");
    assert_eq!((desk.front, desk.activations), (Some(OTHER), vec![]));
    assert_eq!(after.front_window, Some(OTHER.id()));

    let mut desk = Fake::new();
    let (mut lease, origin) = visited(&mut desk);
    desk.on_claim = Some(|desk| desk.front = Some(OTHER));
    restored(&mut lease, &mut desk, &origin);
    assert_eq!((desk.front, desk.activations), (Some(OTHER), vec![]));
}

#[test]
fn a_pointer_the_user_moved_is_left_alone() {
    let mut desk = Fake::new();
    let (mut lease, origin) = visited(&mut desk);
    let observed = lease.origin(&mut desk).expect("the lease");
    let moved = Some(Pixel { x: 5, y: 6 });
    desk.pointer = moved;
    lease.restore(&mut desk, &observed, &origin).expect("read");
    assert_eq!((desk.pointer, desk.front), (moved, Some(HOME)));
}

#[test]
fn only_what_differs_is_written() {
    let mut desk = Fake::new();
    let (mut lease, origin) = visited(&mut desk);
    let observed = lease.origin(&mut desk).expect("the lease");
    let pointer_only = Origin {
        pointer: origin.pointer,
        ..observed.clone()
    };
    lease
        .restore(&mut desk, &observed, &pointer_only)
        .expect("read");
    assert_eq!((desk.front, desk.pointer), (Some(TARGET), Some(ORIGIN)));
    assert_eq!(desk.activations, []);
}

#[test]
fn a_window_on_a_desktop_the_user_left_does_not_pull_them_back() {
    let mut desk = Fake::new();
    let (mut lease, origin) = visited(&mut desk);
    // The user switched desktops and took the target along.
    desk.desktop = "two";
    desk.app(TARGET).desktop = Some("two");
    let observed = lease.origin(&mut desk).expect("the lease");
    let desired = Origin {
        spaces: observed.spaces.clone(),
        ..origin
    };
    lease.restore(&mut desk, &observed, &desired).expect("read");
    assert_eq!((desk.desktop, desk.activations), ("two", vec![]));
}

#[test]
fn a_handle_that_now_names_another_process_is_not_activated() {
    let mut desk = Fake::new();
    let (mut lease, origin) = visited(&mut desk);
    desk.app(HOME).pid = 99;
    restored(&mut lease, &mut desk, &origin);
    assert_eq!((desk.front, desk.activations), (Some(TARGET), vec![]));
}

#[test]
fn what_a_stopped_send_left_down_goes_up_before_the_pointer_leaves() {
    let mut desk = Fake::new();
    let (mut lease, origin) = visited(&mut desk);
    for event in [
        InputEvent::Key {
            key: "shift".to_owned(),
            down: true,
        },
        InputEvent::Key {
            key: "a".to_owned(),
            down: true,
        },
        InputEvent::Key {
            key: "a".to_owned(),
            down: false,
        },
        InputEvent::Button {
            button: Button::Left,
            down: true,
        },
    ] {
        lease.post(&mut desk, &tagged(event)).expect("posts");
    }
    desk.sent.clear();
    restored(&mut lease, &mut desk, &origin);
    assert_eq!(
        desk.packets()[..2],
        [
            Packet::Button {
                button: input::Button::Left,
                down: false
            },
            Packet::Key {
                key: 0x10,
                down: false
            },
        ]
    );
    assert!(matches!(desk.packets()[2], Packet::Move { .. }));

    desk.sent.clear();
    lease.restore(&mut desk, &origin, &origin).expect("read");
    assert_eq!(desk.sent, [], "nothing is released twice");
}

#[test]
fn a_window_chosen_on_the_visited_desktop_ends_the_lease_without_a_wait() {
    let mut desk = Fake::new();
    desk.app(TARGET).desktop = Some("two");
    desk.app(OTHER).desktop = Some("two");
    let (mut lease, origin) = visited(&mut desk);
    desk.front = Some(OTHER);
    let observed = lease.origin(&mut desk).expect("the lease");
    let desired = Origin {
        front_window: observed.front_window.clone(),
        key_pid: observed.key_pid,
        ..origin
    };
    let started = desk.now_ms();
    let after = lease.restore(&mut desk, &observed, &desired).expect("read");
    assert_eq!(desk.now_ms(), started);
    assert_eq!((desk.front, after.spaces), (Some(OTHER), observed.spaces));
}

/// A lease that just jumped to the target's desktop, so the shell drops the restore's switch.
fn just_jumped(desk: &mut Fake) -> (Lease, Origin) {
    desk.app(TARGET).desktop = Some("two");
    desk.settle_ms = 500;
    let mut lease = Lease::default();
    lease.set_tag(TAG);
    let origin = lease.origin(desk).expect("the origin");
    lease.enter(desk, &TARGET.id()).expect("enters");
    desk.sent.clear();
    desk.activations.clear();
    (lease, origin)
}

/// The guard lets the user's keys through again soon after the lease ended.
#[test]
fn a_user_who_types_keeps_their_window_whatever_the_shell_does() {
    for front_ms in [0, 20, 100, 240] {
        let mut desk = Fake::new();
        let (mut lease, origin) = just_jumped(&mut desk);
        desk.front_ms = front_ms;
        desk.is_typing = true;
        restored(&mut lease, &mut desk, &origin);
        assert_eq!(desk.activations, [HOME], "{front_ms} ms");
        assert_eq!(desk.front, Some(HOME), "{front_ms} ms");
        let home = desk.typed_into.iter().position(|window| *window == HOME);
        let after = &desk.typed_into[home.expect("typed into their window")..];
        assert!(after.iter().all(|window| *window == HOME), "{front_ms} ms");
    }
}

/// One key is enough, whenever it comes before the second activation.
#[test]
fn a_key_at_any_step_of_the_second_try_stops_it() {
    let steps: [(usize, &[_], _); 2] = [(2, &[HOME], HOME), (3, &[HOME, TARGET], TARGET)];
    for (claim, activations, front) in steps {
        let mut desk = Fake::new();
        let (mut lease, origin) = just_jumped(&mut desk);
        desk.on_later_claim(claim, Fake::types);
        restored(&mut lease, &mut desk, &origin);
        assert_eq!(desk.activations, activations, "claim {claim}");
        assert_eq!(desk.front, Some(front), "claim {claim}");
    }
}

#[test]
fn without_a_guard_there_is_no_second_try() {
    let mut desk = Fake::new();
    let (mut lease, origin) = just_jumped(&mut desk);
    desk.user_input = None;
    restored(&mut lease, &mut desk, &origin);
    assert_eq!(desk.activations, [HOME]);
}

/// A window in front on a desktop nobody sees takes the user's keys unseen.
#[test]
fn a_restore_that_cannot_change_the_desktop_leaves_the_window_there_in_front() {
    let late: fn(&mut Fake) = |desk| desk.settle_ms = 5_000;
    let denied: fn(&mut Fake) = |desk| desk.allows.extend([true, false]);
    let slow: fn(&mut Fake) = |desk| {
        desk.pause_ms = 800;
    };
    for (case, fault) in [("late", late), ("denied", denied), ("slow", slow)] {
        let mut desk = Fake::new();
        let (mut lease, origin) = just_jumped(&mut desk);
        fault(&mut desk);
        let after = restored(&mut lease, &mut desk, &origin);
        assert_eq!((desk.front, desk.desktop), (Some(TARGET), "two"), "{case}");
        assert_eq!(after.front_window, Some(TARGET.id()), "{case}");
    }
}

#[test]
fn a_restore_right_after_the_entry_switch_is_tried_once_more() {
    let mut desk = Fake::new();
    desk.app(TARGET).desktop = Some("two");
    desk.settle_ms = 500;
    let mut lease = Lease::default();
    lease.set_tag(TAG);
    let origin = lease.origin(&mut desk).expect("the origin");
    lease.enter(&mut desk, &TARGET.id()).expect("enters");
    let observed = lease.origin(&mut desk).expect("the visit");
    desk.sent.clear();
    desk.activations.clear();

    let attempt = lease.restore_attempt(&mut desk, &observed, &origin);
    assert_eq!(attempt.end.expect("reads back"), origin);
    assert_eq!((desk.front, desk.desktop), (Some(HOME), "one"));
    assert_eq!(
        desk.activations,
        [HOME, TARGET, HOME],
        "the switch was dropped, the front came back to the target and the retry landed"
    );
    assert_eq!(
        attempt.steps,
        Steps {
            front_ms: Some(0),
            desktop_ms: Some(690),
            second_try: SecondTry::Tried(Tried {
                hand_back_ms: Some(600),
                activated_ms: Some(650),
                end: TryEnd::Switched,
            }),
        }
    );
}

#[test]
fn a_slow_front_in_a_restore_nobody_disturbs_leaves_the_visited_window_in_front() {
    let mut desk = Fake::new();
    desk.app(TARGET).desktop = Some("two");
    desk.settle_ms = 500;
    let mut lease = Lease::default();
    lease.set_tag(TAG);
    let origin = lease.origin(&mut desk).expect("the origin");
    lease.enter(&mut desk, &TARGET.id()).expect("enters");
    let observed = lease.origin(&mut desk).expect("the visit");
    desk.front_ms = 240;
    desk.sent.clear();
    desk.activations.clear();

    let attempt = lease.restore_attempt(&mut desk, &observed, &origin);
    let after = attempt.end.expect("reads back");
    assert_eq!(after.front_window, observed.front_window);
    assert_eq!(after.spaces, observed.spaces);
    assert_ne!(after.spaces, origin.spaces);
    assert_eq!((desk.front, desk.desktop), (Some(TARGET), "two"));
    assert_eq!(desk.activations, [HOME, TARGET]);
    assert_eq!(
        attempt.steps,
        Steps {
            front_ms: Some(240),
            desktop_ms: Some(840),
            second_try: SecondTry::Tried(Tried {
                hand_back_ms: Some(840),
                activated_ms: None,
                end: TryEnd::TooLittleTime,
            }),
        }
    );
    for _ in 0..25 {
        desk.pause();
    }
    assert_eq!(
        (desk.front, desk.desktop),
        (Some(TARGET), "two"),
        "the visited window stays in front on its desktop"
    );
}

#[test]
fn the_pointer_goes_back_under_the_tag_of_the_last_input() {
    let mut desk = Fake::new();
    let mut lease = Lease::default();
    let origin = lease.origin(&mut desk).expect("the origin");
    lease
        .post(
            &mut desk,
            &tagged(InputEvent::PointerMove(point(90.0, 80.0))),
        )
        .expect("moves");
    desk.sent.clear();
    assert_eq!(restored(&mut lease, &mut desk, &origin), origin);
    assert!(matches!(desk.sent[..], [(Packet::Move { .. }, TAG)]));
}
