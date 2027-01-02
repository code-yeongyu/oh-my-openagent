use super::kit::{FakeServer, APP, TAG, TARGET, USER_APP};
use crate::keys::subscriptions::Subscriptions;
use crate::keys::KeyRoute;

/// Asks for `pid` once per move of a stroke; answers how often it was registered.
fn asked(subscriptions: &mut Subscriptions, pid: u32, works: bool) -> usize {
    let mut asked = 0;
    for _move in 0..4 {
        subscriptions.want(pid, |_| {
            asked += 1;
            works
        });
    }
    asked
}

#[test]
fn a_failed_registration_costs_its_wait_once_in_a_stroke() {
    let mut subscriptions = Subscriptions::default();
    assert_eq!(asked(&mut subscriptions, APP, false), 1);
    assert_eq!(asked(&mut subscriptions, USER_APP, true), 1, "another one");
    subscriptions.stroke_ended();
    assert_eq!(asked(&mut subscriptions, APP, true), 1, "tried again");
    subscriptions.stroke_ended();
    assert_eq!(asked(&mut subscriptions, APP, true), 0, "kept");
}

#[test]
fn a_stroke_ends_once_however_it_went() {
    let mut server = FakeServer::new();
    let mut route = KeyRoute::new(&mut server);
    route.key(TARGET, "a", true, TAG).expect("primed");
    assert_eq!(route.desk.strokes_ended, 0, "a is held");
    route.key(TARGET, "a", false, TAG).expect("released");
    assert_eq!(route.desk.strokes_ended, 1);
    route.desk.unreadable.push(APP);
    assert!(route.key(TARGET, "a", true, TAG).is_err());
    drop(route);
    assert_eq!(server.strokes_ended, 2);
}
