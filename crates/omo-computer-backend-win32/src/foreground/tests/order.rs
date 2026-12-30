//! A lease leaves the windows stacked as they were.

use omo_computer_core::backend::foreground::Origin;

use super::kit::{Fake, DIALOG, HOME, OTHER, TAG, TARGET};
use super::stack::Stack;
use crate::foreground::desk::Window;
use crate::foreground::lease::Lease;

const FOURTH: Window = Window(400);

fn desk(order: &[Window]) -> Fake {
    let mut desk = Fake::new();
    desk.stack = Stack(order.to_vec());
    desk
}

fn lease(desk: &mut Fake) -> (Lease, Origin) {
    let mut lease = Lease::default();
    lease.set_tag(TAG);
    let origin = lease.origin(desk).expect("the origin");
    (lease, origin)
}

fn restore(lease: &mut Lease, desk: &mut Fake, origin: &Origin) {
    let observed = lease.origin(desk).expect("the lease");
    lease.restore(desk, &observed, origin).expect("a read-back");
}

#[test]
fn the_target_goes_back_under_the_windows_it_was_raised_over() {
    for (order, elsewhere) in [
        (vec![HOME, OTHER, TARGET, FOURTH], false),
        (vec![HOME, OTHER, FOURTH, TARGET], false),
        (vec![HOME, TARGET, OTHER, FOURTH], false),
        (vec![HOME, OTHER, TARGET, FOURTH], true),
    ] {
        let mut desk = desk(&order);
        if elsewhere {
            desk.app(TARGET).desktop = Some("two");
        }
        let (mut lease, origin) = lease(&mut desk);
        lease.enter(&mut desk, &TARGET.id()).expect("enters");
        assert_eq!(desk.stack.0[0], TARGET);
        restore(&mut lease, &mut desk, &origin);
        assert_eq!(desk.stack.0, order);
        assert_eq!(desk.front, Some(HOME));
    }
}

#[test]
fn every_window_one_lease_visited_goes_back() {
    let order = [HOME, OTHER, TARGET, FOURTH, DIALOG];
    for visits in [[TARGET, DIALOG], [DIALOG, TARGET], [TARGET, OTHER]] {
        let mut desk = desk(&order);
        let (mut lease, origin) = lease(&mut desk);
        for window in visits.into_iter().chain([visits[0]]) {
            lease.enter(&mut desk, &window.id()).expect("enters");
        }
        restore(&mut lease, &mut desk, &origin);
        assert_eq!(desk.stack.0, order, "{visits:?}");
    }
}

#[test]
fn a_refused_entry_leaves_the_order_as_it_was() {
    let order = [HOME, OTHER, TARGET, FOURTH];
    let mut desk = desk(&order);
    desk.app(TARGET).desktop = Some("two");
    // The window comes to the front and its desktop never follows.
    desk.switch_ms = 60_000;
    let (mut lease, _) = lease(&mut desk);
    assert!(lease.enter(&mut desk, &TARGET.id()).is_err());
    assert_eq!((desk.front, desk.stack.0), (Some(HOME), order.to_vec()));
}

#[test]
fn an_order_the_user_chose_is_left_alone() {
    let order = [HOME, OTHER, TARGET, FOURTH];
    // They brought up another window during the lease.
    let mut chosen = desk(&order);
    let (mut first, origin) = lease(&mut chosen);
    first.enter(&mut chosen, &TARGET.id()).expect("enters");
    let observed = first.origin(&mut chosen).expect("the lease");
    chosen.stack.raise(FOURTH);
    chosen.front = Some(FOURTH);
    first
        .restore(&mut chosen, &observed, &origin)
        .expect("a read-back");
    assert_eq!(chosen.stack.0, [FOURTH, TARGET, HOME, OTHER]);

    // They sent a window that was above the target to the bottom.
    let mut lowered = desk(&order);
    let (mut second, origin) = lease(&mut lowered);
    second.enter(&mut lowered, &TARGET.id()).expect("enters");
    lowered.stack.put_behind(OTHER, FOURTH);
    restore(&mut second, &mut lowered, &origin);
    assert_eq!(lowered.stack.0, [HOME, TARGET, FOURTH, OTHER]);
}

#[test]
fn a_window_that_closed_during_the_lease_is_passed_over() {
    let order = [HOME, OTHER, TARGET, FOURTH];
    for (closed, left) in [
        (OTHER, vec![HOME, TARGET, FOURTH]),
        (FOURTH, vec![HOME, OTHER, TARGET]),
        (TARGET, vec![HOME, OTHER, FOURTH]),
    ] {
        let mut desk = desk(&order);
        let (mut lease, origin) = lease(&mut desk);
        lease.enter(&mut desk, &TARGET.id()).expect("enters");
        let observed = lease.origin(&mut desk).expect("the lease");
        desk.apps.remove(&closed.0);
        desk.stack.0.retain(|window| *window != closed);
        if closed == TARGET {
            desk.stack.raise(HOME);
            desk.front = Some(HOME);
        }
        lease
            .restore(&mut desk, &observed, &origin)
            .expect("a read-back");
        assert_eq!((desk.front, desk.stack.0), (Some(HOME), left), "{closed:?}");
    }
}

/// The session restores nothing when the user already is where they want to be.
#[test]
fn a_lease_that_was_never_restored_does_not_reach_into_the_next() {
    let mut desk = desk(&[HOME, OTHER, TARGET, FOURTH]);
    let (mut lease, _) = lease(&mut desk);
    lease.enter(&mut desk, &TARGET.id()).expect("enters");
    desk.stack.raise(HOME);
    desk.front = Some(HOME);
    let origin = lease.origin(&mut desk).expect("the origin");
    lease.enter(&mut desk, &OTHER.id()).expect("enters");
    restore(&mut lease, &mut desk, &origin);
    assert_eq!(desk.stack.0, [HOME, TARGET, OTHER, FOURTH]);
}
