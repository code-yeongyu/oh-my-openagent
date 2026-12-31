//! The user changes their mind while a session runs.

use std::sync::{Arc, Mutex};

use omo_computer_backend_fake::RecordingSink;
use omo_computer_core::results::ConsentFault;
use serde_json::{json, Value};

use super::session_tests::{capture, params, reason, session};
use crate::consent::{ConsentSource, ConsentView};
use crate::lease::{Holder, SessionToken};
use crate::Session;

type Answer = Result<Value, ConsentFault>;

/// What the host has written, and what it writes once the session has looked `after` more times.
#[derive(Clone)]
pub(crate) struct Host(Arc<Mutex<Written>>);

struct Written {
    now: Answer,
    later: Option<(u32, Answer)>,
}

impl Host {
    pub(crate) fn new(view: Value) -> Self {
        Self(Arc::new(Mutex::new(Written {
            now: Ok(view),
            later: None,
        })))
    }

    pub(crate) fn write(&self, answer: Answer) {
        self.0.lock().expect("host").now = answer;
    }

    fn write_after(&self, looks: u32, answer: Answer) {
        self.0.lock().expect("host").later = Some((looks, answer));
    }
}

impl ConsentSource for Host {
    fn read(&mut self) -> Answer {
        let mut state = self.0.lock().expect("host");
        if let Some((looks, next)) = state.later.take() {
            if looks == 0 {
                state.now = next;
            } else {
                state.later = Some((looks - 1, next));
            }
        }
        state.now.clone()
    }
}

pub(crate) fn view(changes: &Value) -> Value {
    let mut view = json!({"stopHotkey": null, "grants": ["computer:read", "computer:exec"]});
    view.as_object_mut()
        .expect("view")
        .extend(changes.as_object().expect("changes").clone());
    view
}

fn started() -> (Session, Host, RecordingSink) {
    let sink = RecordingSink::default();
    let mut session = session(
        &json!({"object": true, "ax": {"1": {"role": "window", "title": "t"}}}),
        &sink,
        None,
    );
    let host = Host::new(view(&json!({})));
    session.set_consent_source(Box::new(host.clone()));
    session
        .open(params(json!({"reportMode": "object"})))
        .expect("open");
    session.stop_path_start(params(json!({})));
    (session, host, sink)
}

fn type_text(session: &mut Session, text: &str) -> Result<(), (String, Option<String>)> {
    let call = params(json!({"target": "1", "text": text}));
    session.type_text(call).map(drop).map_err(|refused| {
        let reason = refused
            .refusal
            .reason
            .map(|reason| reason.wire().to_owned());
        (refused.refusal.code.wire().to_owned(), reason)
    })
}

fn refused(reason: &str) -> Result<(), (String, Option<String>)> {
    Err(("ControlRequired".to_owned(), Some(reason.to_owned())))
}

#[test]
fn a_withdrawal_stops_a_text_between_two_characters() {
    let (mut session, host, sink) = started();
    let text = "abcdefghijklmnopqrstuvwxyz".repeat(8);
    host.write_after(40, Ok(view(&json!({"grants": ["computer:read"]}))));
    assert_eq!(type_text(&mut session, &text), refused("authority_changed"));
    let typed = sink.lines().join("\n");
    assert!(typed.contains("abc"), "it had begun: {typed}");
    assert!(!typed.contains(&text), "the rest was not sent: {typed}");
}

#[test]
fn every_fault_ends_what_was_allowed_and_a_new_file_admits_the_next_call() {
    for fault in [ConsentFault::Tampered, ConsentFault::Missing] {
        let (mut session, host, _sink) = started();
        type_text(&mut session, "a").expect("allowed");
        session.control_grant(params(json!({"reason": "test"})));
        session.control_acquire().expect("lease");
        host.write(Err(fault));
        assert!(!session.holds_lease(), "{fault:?}");
        let is_tampered = session.consent().view().tampered;
        assert_eq!(is_tampered, fault == ConsentFault::Tampered);
        // Such a view names no stop chord either, so nobody could stop the input.
        let deaf = ("StopPathUnavailable".to_owned(), Some("deaf".to_owned()));
        assert_eq!(type_text(&mut session, "b"), Err(deaf));
        host.write(Ok(view(&json!({}))));
        assert!(!session.holds_lease());
        session
            .control_acquire()
            .expect_err("the grant is gone too");
        session
            .observe(params(json!({"target": "1"})))
            .expect("read");
        type_text(&mut session, "c").expect("allowed again");
    }
}

#[test]
fn a_wider_view_leaves_a_running_lease_alone() {
    let (mut session, host, sink) = started();
    host.write(Ok(view(&json!({"scope": ["Notes"]}))));
    session.control_grant(params(json!({"reason": "test"})));
    session
        .control_acquire()
        .expect_err("narrower: the grant went");
    session.control_grant(params(json!({"reason": "test"})));
    session.control_acquire().expect("lease");
    host.write(Ok(view(&json!({}))));
    assert!(session.holds_lease());
    assert!(!sink.lines().iter().any(|line| line == "presence hide"));
}

#[test]
fn a_withdrawal_gives_the_windows_back_and_a_new_chord_is_armed() {
    let (mut session, host, _sink) = started();
    type_text(&mut session, "a").expect("allowed");
    let window = ["1".to_owned()];
    let is_reserved = |session: &Session| {
        let control = &session.funnel.control;
        let other = SessionToken::in_memory(Holder {
            session_id: "other".to_owned(),
            agent: "other".to_owned(),
        });
        let now = control.now_ms();
        control.reservations.check(&other, &window, now).is_err()
    };
    assert!(is_reserved(&session));
    host.write(Ok(view(&json!({"stopHotkey": "ctrl+alt+k"}))));
    session.stop_path_heartbeat();
    assert_eq!(
        session.funnel.control.armed_chord.as_deref(),
        Some("ctrl+alt+k")
    );
    assert!(is_reserved(&session), "another chord withdraws nothing");
    host.write(Ok(view(&json!({"computerUse": false}))));
    session.stop_path_heartbeat();
    assert!(!is_reserved(&session));
}

/// Allows input until the agent has a button down.
struct UntilPressed(RecordingSink);

impl ConsentSource for UntilPressed {
    fn read(&mut self) -> Answer {
        let sent = self.0.lines();
        let is_pressed = sent
            .iter()
            .any(|line| line.ends_with("button left down=true"));
        Ok(view(&if is_pressed {
            json!({"grants": ["computer:read"]})
        } else {
            json!({})
        }))
    }
}

/// A button let go after the lease ended would drop what it drags on the user's own desktop.
#[test]
fn a_withdrawal_during_a_drag_lets_go_before_the_lease_ends() {
    let (mut session, _host, sink) = started();
    session.set_consent_source(Box::new(UntilPressed(sink.clone())));
    session.control_grant(params(json!({"reason": "test"})));
    session.control_acquire().expect("lease");
    capture(&mut session, "desktop");
    let dragged = session.drag(params(json!({
        "target": "desktop", "from": {"x": 5, "y": 5}, "to": {"x": 9, "y": 9}
    })));
    assert_eq!(
        reason(&dragged),
        Some(("ControlRequired", Some("authority_changed")))
    );
    assert!(!session.holds_lease());
    let lines = sink.lines();
    let at = |end: &str| lines.iter().position(|line| line.ends_with(end));
    let up = at("button left down=false").expect("the button went up");
    assert!(at("button left down=true").expect("pressed") < up);
    assert!(
        up < at("presence hide").expect("the lease ended"),
        "{lines:?}"
    );
}

#[test]
fn a_view_is_narrower_when_anything_it_allowed_is_gone() {
    let of = |changes: Value| ConsentView::from_host(view(&changes));
    let notes = json!({"appKey": "Notes", "path": "/notes"});
    for (what, wide, narrow) in [
        ("computer use", json!({}), json!({"computerUse": false})),
        ("a tier", json!({}), json!({"grants": ["computer:read"]})),
        ("full access", json!({"fullAccess": true}), json!({})),
        ("foreground", json!({}), json!({"foreground": "never"})),
        ("tampered", json!({}), json!({"tampered": true})),
        ("a first scope", json!({}), json!({"scope": ["Notes"]})),
        (
            "an app of the scope",
            json!({"scope": ["Notes", "Mail"]}),
            json!({"scope": ["Mail"]}),
        ),
        (
            "an allowed app",
            json!({"apps": {"allow": [notes]}}),
            json!({"apps": {"allow": []}}),
        ),
        (
            "a denied app",
            json!({}),
            json!({"apps": {"deny": ["Notes"]}}),
        ),
    ] {
        let (wide, narrow) = (of(wide), of(narrow));
        assert!(narrow.is_narrower_than(&wide), "{what}");
        assert!(!wide.is_narrower_than(&narrow), "{what}: the other way");
        assert!(!wide.is_narrower_than(&wide), "{what}: the same");
    }
}
