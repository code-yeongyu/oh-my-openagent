//! The user ends the lease while a stroke runs beside it: no new key goes out, and what was taken
//! still goes back.

use omo_computer_core::backend::Refusal;
use omo_computer_core::error::{EngineCode, Reason};
use omo_computer_core::report::FocusRestoration;

use super::kit::{Effect, FakeServer, Happens, Move, APP, SIBLING, TAG, TARGET, WANTED};
use crate::keys::KeyRoute;

const UNPROVEN: Refusal = Refusal::new(EngineCode::BackgroundUnavailable, Reason::KeyRouteUnproven);

/// The code and the direction of every key event that landed.
fn landed(server: &FakeServer) -> Vec<(u16, bool)> {
    let events = server.received.iter();
    events.map(|(_, event)| (event.code, event.down)).collect()
}

#[test]
fn an_ended_lease_refuses_the_next_press_of_a_stroke_and_not_its_releases() {
    let mut server = FakeServer::new();
    server.after_keys = Some((1, Happens::LeaseEnds));
    let mut route = KeyRoute::new(&mut server);
    route.key(TARGET, "cmd", true, TAG).expect("primed");
    assert_eq!(route.key(TARGET, "s", true, TAG), Err(UNPROVEN));
    assert_eq!(route.restoration(), FocusRestoration::Restored);
    drop(route);
    assert_eq!(landed(&server), [(55, true), (55, false)]);
}

#[test]
fn an_ended_lease_refuses_a_press_into_a_window_that_is_already_key() {
    let mut server = FakeServer::new();
    server.happens(Happens::AppFocuses(Some(WANTED)));
    server.happens(Happens::LeaseEnds);
    let refused = KeyRoute::new(&mut server).key(TARGET, "a", true, TAG);
    assert_eq!(refused, Err(UNPROVEN));
    assert_eq!(landed(&server), []);
}

#[test]
fn an_ended_lease_stops_the_text_before_the_next_character() {
    let mut server = FakeServer::new();
    server.after_keys = Some((4, Happens::LeaseEnds));
    let mut route = KeyRoute::new(&mut server);
    let sent = route.text(TARGET, "hello", TAG, &mut || false);
    assert_eq!((sent.sent, sent.refusal), (2, Some(UNPROVEN)));
    assert_eq!(route.desk.text_in(WANTED), "he");
}

#[test]
fn a_lease_that_ends_in_the_settle_leaves_the_key_window_alone() {
    let mut server = FakeServer::new();
    server.ended_at = Some(10_005);
    let refused = KeyRoute::new(&mut server).key(TARGET, "a", true, TAG);
    assert_eq!(refused, Err(UNPROVEN));
    assert_eq!(server.moves, [Move::FocusRecord(WANTED)]);
}

/// Only the wait of a priming ends with the lease, at the first look after it.
#[test]
fn a_priming_does_not_wait_on_after_the_lease() {
    let mut server = FakeServer::new();
    server.effects = [Effect::Ignored].into();
    server.ended_at = Some(10_020);
    server.at = Some((10_030, Happens::AppFocuses(Some(103))));
    let refused = KeyRoute::new(&mut server).key(TARGET, "a", true, TAG);
    assert_eq!(refused, Err(UNPROVEN));
    assert_eq!(server.elapsed(), 30);
}

#[test]
fn a_hand_back_waits_for_its_effect_after_the_lease_has_ended() {
    let mut server = FakeServer::new();
    server.effects = [Effect::Works, Effect::Late(20)].into();
    server.after_keys = Some((2, Happens::LeaseEnds));
    let mut route = KeyRoute::new(&mut server);
    assert_eq!(route.text(TARGET, "a", TAG, &mut || false).sent, 1);
    assert_eq!(route.restoration(), FocusRestoration::Restored);
    assert_eq!(route.desk.key_window(APP), Some(SIBLING));
}
