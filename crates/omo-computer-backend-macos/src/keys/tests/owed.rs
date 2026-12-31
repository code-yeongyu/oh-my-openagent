//! A key whose release was withheld is down until it is paid: before the next key into the same
//! window, or by a stop.

use omo_computer_core::backend::{Delivered, Refusal};
use omo_computer_core::error::{EngineCode, Reason};

use super::kit::{FakeServer, Happens, APP, SIBLING, TAG, TARGET, WANTED};
use crate::keys::keymap::COMMAND;
use crate::keys::seam::KeyTarget;
use crate::keys::KeyRoute;

const UNPROVEN: Refusal = Refusal::new(EngineCode::BackgroundUnavailable, Reason::KeyRouteUnproven);
const NOT_POSTED: Refusal = Refusal::bare(EngineCode::BackgroundUnavailable);
const WITHHELD: Delivered = Delivered { count: 0, of: 1 };
const A: u16 = 0;
const CMD: u16 = 55;
const N: u16 = 45;

/// Where each key event landed: the window, the code, the direction and the modifiers.
type Landed = (Option<u32>, u16, bool, u64);

fn landed(server: &FakeServer, from: usize) -> Vec<Landed> {
    let events = server.received[from..].iter();
    events
        .map(|(window, e)| (*window, e.code, e.down, e.flags))
        .collect()
}

/// A stroke of cmd and n that lost the keyboard to window 103 before either release.
fn owing(server: &mut FakeServer) -> KeyRoute<&mut FakeServer> {
    server.after_keys = Some((2, Happens::AppFocuses(Some(103))));
    let mut route = KeyRoute::new(server);
    for (name, down) in [("cmd", true), ("n", true)] {
        route
            .key(TARGET, name, down, TAG)
            .expect("the target is key");
    }
    // Released in the order of the presses, so the order of the payment is not this one's.
    for name in ["cmd", "n"] {
        assert_eq!(route.key(TARGET, name, false, TAG), Ok(WITHHELD), "{name}");
    }
    assert_eq!(landed(route.desk, 2), []);
    route
}

#[test]
fn a_window_that_is_key_again_gets_its_owed_releases_before_the_next_press() {
    let mut server = FakeServer::new();
    let mut route = owing(&mut server);
    route.key(TARGET, "a", true, TAG).expect("primed again");
    let paid = [
        (Some(WANTED), N, false, COMMAND),
        (Some(WANTED), CMD, false, 0),
        (Some(WANTED), A, true, 0),
    ];
    assert_eq!(landed(route.desk, 2), paid);
}

#[test]
fn a_release_owed_to_another_window_stays_owed() {
    let mut server = FakeServer::new();
    let mut route = owing(&mut server);
    let sibling = KeyTarget {
        pid: APP,
        window: SIBLING,
    };
    route.key(sibling, "a", true, TAG).expect("primed");
    assert_eq!(landed(route.desk, 2), [(Some(SIBLING), A, true, 0)]);
}

#[test]
fn a_key_is_refused_while_an_owed_release_does_not_go_out() {
    let mut server = FakeServer::new();
    let mut route = owing(&mut server);
    route.desk.refuse_releases = true;
    assert_eq!(route.key(TARGET, "a", true, TAG), Err(NOT_POSTED));
    let text = route.text(TARGET, "b", TAG, &mut || false);
    assert_eq!((text.sent, text.refusal), (0, Some(NOT_POSTED)));
    assert_eq!(landed(route.desk, 2), []);
}

#[test]
fn a_key_is_refused_when_a_paid_release_moves_the_focus() {
    let mut server = FakeServer::new();
    let mut route = owing(&mut server);
    route.desk.after_keys = Some((4, Happens::AppFocuses(Some(103))));
    assert_eq!(route.key(TARGET, "a", true, TAG), Err(UNPROVEN));
    let releases = [
        (Some(WANTED), N, false, COMMAND),
        (Some(WANTED), CMD, false, 0),
    ];
    assert_eq!(landed(route.desk, 2), releases);
}

/// The other window has the keyboard, as it would when the user lifts a real key.
#[test]
fn a_stop_posts_an_owed_release_wherever_the_focus_is() {
    let mut server = FakeServer::new();
    let mut route = owing(&mut server);
    route.finish();
    assert_eq!(landed(route.desk, 2), [], "only a stop does");
    route.desk.refuse_post = true;
    assert!(!route.release_all(), "nothing went out");
    route.desk.refuse_post = false;
    assert!(route.release_all());
    let releases = [(Some(103), N, false, COMMAND), (Some(103), CMD, false, 0)];
    assert_eq!(landed(route.desk, 2), releases);
    assert!(route.release_all());
    assert_eq!(route.desk.received.len(), 4, "each key once");
}

#[test]
fn a_stop_in_an_open_stroke_releases_what_is_held() {
    let mut server = FakeServer::new();
    server.after_keys = Some((1, Happens::AppFocuses(Some(103))));
    let mut route = KeyRoute::new(&mut server);
    route.key(TARGET, "cmd", true, TAG).expect("primed");
    assert!(route.release_all());
    assert_eq!(landed(route.desk, 1), [(Some(103), CMD, false, 0)]);
    assert_eq!(
        route.desk.key_window(APP),
        Some(103),
        "and leaves the focus"
    );
}

#[test]
fn a_stop_owes_a_window_that_is_gone_nothing() {
    let mut server = FakeServer::new();
    let mut route = owing(&mut server);
    route.desk.happens(Happens::WindowCloses);
    assert!(route.release_all());
    assert_eq!(landed(route.desk, 2), []);
}
