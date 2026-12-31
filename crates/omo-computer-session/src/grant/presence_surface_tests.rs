//! What a lease does with its presence surface: the session's colour, and an end when it is lost.
use omo_computer_core::backend::foreground::{Foreground, Origin, Visit};
use omo_computer_core::backend::{Backend, BackendResult, Colour};
use serde_json::json;

use super::input_guard_rig::{Rig, STOPPED};
use super::origin::Lease;
use super::origin_tests::visit;
use super::session_tests::{params, reason};
use crate::presence::LeaseEnd;

#[test]
fn the_surface_shows_in_the_colour_of_the_sessions_cursor() {
    let mut rig = Rig::scripted(json!({}));
    visit(&mut rig.s).expect("visit");
    let feed = rig.s.cursor_reports().expect("open feed");
    let cursor = Colour::parse(feed.latest().expect("the click").colour);
    assert!(cursor.is_some());
    assert_eq!(rig.fake.presence_colour(), cursor);
}

#[test]
fn a_lost_surface_ends_the_lease_once_and_is_reported() {
    let mut rig = Rig::scripted(json!({"cursor":{"x":10,"y":10}}));
    let original = rig.fake.origin().expect("origin");
    visit(&mut rig.s).expect("visit");
    rig.fake.lose_presence_at(3000);
    rig.idle_until(8000);
    let at = rig.fake.clock().now_ms();
    assert!((3000..=3500).contains(&at), "ended at {at}");
    assert!(!rig.s.holds_lease());
    assert_eq!(rig.ended(), Some(LeaseEnd::PresenceLost));
    assert_eq!(rig.fake.origin().expect("after"), original);
    assert_eq!(rig.count("restore_space"), 1);
    visit(&mut rig.s).expect("the next lease shows it again");
    assert_eq!(rig.count("presence show"), 2);
}

/// Every event takes a second, longer than the pointer needs to land before the first one.
#[test]
fn a_surface_lost_during_a_call_stops_its_send() {
    for (lost_at, sent, released) in [(1, 0, 0), (1700, 3, 1)] {
        let mut rig = Rig::scripted(json!({"delay_ms":{"pointer_move":1000,"click":1000}}));
        rig.fake.lose_presence_at(lost_at);
        let refused = visit(&mut rig.s);
        assert_eq!(
            reason(&refused),
            Some(("ControlRequired", Some("no_presence_surface"))),
            "lost at {lost_at}"
        );
        assert_eq!(rig.count("post_input"), sent, "lost at {lost_at}");
        let sent = rig.sink.lines();
        let ups = sent
            .iter()
            .filter(|line| line.ends_with("button left down=false"));
        assert_eq!(ups.count(), released, "a pressed button: {lost_at}");
        assert!(!rig.s.holds_lease());
        assert_eq!(
            rig.count("presence show"),
            1,
            "the call never takes it back"
        );
    }
}

#[test]
fn an_escape_outranks_a_lost_surface() {
    let mut rig = Rig::scripted(json!({"input_tap_timeline":[{"t_ms":3000,"kind":"escape"}]}));
    visit(&mut rig.s).expect("visit");
    rig.fake.lose_presence_at(3000);
    rig.idle_until(8000);
    assert_eq!(rig.ended(), Some(LeaseEnd::Escape));
}

/// A desktop the lease left as it found it, with a key still down.
#[derive(Default)]
struct KeyDown(Vec<&'static str>);

impl Backend for KeyDown {
    fn foreground(&mut self) -> Option<&mut dyn Foreground> {
        Some(self)
    }
}

impl Foreground for KeyDown {
    fn origin(&mut self) -> BackendResult<Origin> {
        self.0.push("origin");
        Ok(Origin::default())
    }

    fn enter(&mut self, _window: &str) -> BackendResult<Visit> {
        unreachable!("the lease only ends")
    }

    fn restore(&mut self, _observed: &Origin, _desired: &Origin) -> BackendResult<Origin> {
        unreachable!("nothing differs")
    }

    fn release_held(&mut self) {
        self.0.push("release");
    }
}

#[test]
fn a_lease_that_restores_nothing_still_releases_what_is_held() {
    let mut desktop = KeyDown::default();
    let restoration = Lease::for_test(Origin::default(), Origin::default()).restore(&mut desktop);
    assert!(restoration.focus.is_none() && restoration.space.is_none());
    assert_eq!(desktop.0, ["release", "origin"]);
}

/// The user's input while the surface is still coming up ends the lease before it began.
#[test]
fn input_while_a_surface_hangs_is_not_forgotten_with_the_lease() {
    for (kind, refused, may_retake) in [
        ("escape", STOPPED, false),
        ("key", Some(("UserIntervened", None)), true),
    ] {
        let mut rig = Rig::scripted(json!({"input_tap_timeline":[{"t_ms":50,"kind":kind}]}));
        rig.fake.hang_presence(100);
        assert_eq!(reason(&rig.s.control_acquire()), refused, "{kind}");
        assert!(!rig.s.holds_lease());
        rig.s
            .control_acquire()
            .expect_err("the user ended the approval");
        rig.s.control_grant(params(json!({"reason":"again"})));
        assert_eq!(rig.s.control_acquire().is_ok(), may_retake, "{kind}");
    }
    // The call that wanted the lease stops with the same answer, and only its app is stopped.
    let mut rig = Rig::scripted(json!({"input_tap_timeline":[{"t_ms":700,"kind":"escape"}]}));
    rig.fake.hang_presence(1_000);
    assert_eq!(reason(&visit(&mut rig.s)), STOPPED);
    assert_eq!(rig.count("post_input"), 0);
    let mut rig = rig.next_cell("after");
    assert_eq!(reason(&visit(&mut rig.s)), STOPPED);
    assert!(!rig.s.consent().is_foreground_stopped(), "one app only");
}
