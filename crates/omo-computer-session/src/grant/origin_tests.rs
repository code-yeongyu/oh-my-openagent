use omo_computer_backend_fake::{
    fixtures_dir, FakeBackend, FakeClock, FakeScenario, RecordingSink, StopPathScript,
};
use omo_computer_core::backend::foreground::Foreground;
use serde_json::{json, Value};

use super::session_tests::{capture, params, reason};
use crate::Session;

fn setup_script(script: FakeScenario) -> (Session, FakeBackend, RecordingSink) {
    let sink = RecordingSink::default();
    let backend = FakeBackend::with_parts(script, FakeClock::default(), sink.clone())
        .with_stop_path(StopPathScript::Live);
    let handle = backend.handle();
    let mut s = Session::new(Box::new(backend));
    s.open(params(json!({"reportMode":"object"})))
        .expect("open");
    s.stop_path_start(params(json!({})));
    s.control_grant(params(json!({"reason":"visit"})));
    (s, handle, sink)
}

fn setup(name: &str) -> (Session, FakeBackend, RecordingSink) {
    let script =
        FakeScenario::load(&fixtures_dir().join(format!("v3-{name}.json"))).expect("fixture");
    setup_script(script)
}

pub(super) fn scripted(extra: Value) -> (Session, FakeBackend, RecordingSink) {
    setup_script(super::session_tests::scenario(&extra))
}

pub(super) fn visit(s: &mut Session) -> Result<(), crate::Refused> {
    capture(s, "2");
    s.click(params(
        json!({"target":"2","delivery":"foreground","x":5,"y":5}),
    ))
    .map(|_| ())
}

pub(super) fn next(s: &mut Session) -> Value {
    capture(s, "1");
    let reply = s
        .click(params(json!({"target":"1","x":5,"y":5})))
        .expect("background");
    serde_json::to_value(reply).expect("report")
}

#[test]
fn repeated_visits_share_one_origin_until_ten_seconds_after_the_last_report() {
    let (mut s, mut fake, sink) = setup("space-visit-restored");
    let original = fake.origin().expect("origin");
    s.control_acquire().expect("explicit");
    visit(&mut s).expect("first");
    let entered = fake.origin().expect("entered");
    assert_eq!(entered.spaces["1"], "B");
    assert_eq!(entered.front_window.as_deref(), Some("2"));
    assert_eq!(entered.key_pid, Some(4343));
    assert_ne!(entered.pointer, original.pointer);
    fake.clock().advance(6000);
    visit(&mut s).expect("second");
    fake.clock().advance(9999);
    assert!(s.holds_lease());
    fake.clock().advance(1);
    s.stop_path_heartbeat();
    assert!(!s.holds_lease());
    assert_eq!(fake.origin().expect("returned"), original);
    s.control_release();
    let lines = sink.lines();
    assert_eq!(
        lines
            .iter()
            .filter(|l| l.starts_with("restore_space"))
            .count(),
        1
    );
    assert!(lines.last().expect("hide").contains("presence hide"));
    let report = next(&mut s);
    assert_eq!(report["spaceRestoration"], "restored");
    assert_eq!(report["focusRestoration"], "restored");
    assert!(next(&mut s).get("spaceRestoration").is_none());
}

#[test]
fn revoke_preserves_the_users_new_space_but_restores_other_components() {
    let (mut s, mut fake, sink) = setup("user-moved-on");
    let mut expected = fake.origin().expect("origin");
    visit(&mut s).expect("visit");
    fake.clock().advance(5000);
    s.control_revoke();
    expected.spaces.insert("1".into(), "C".into());
    assert_eq!(fake.origin().expect("after"), expected);
    assert!(!sink.lines().iter().any(|l| l.starts_with("restore_space")));
    let report = next(&mut s);
    assert_eq!(report["spaceRestoration"], "user_moved_on");
    assert_eq!(report["focusRestoration"], "restored");
}

#[test]
fn unverified_activation_refuses_before_input_and_unwinds_presence() {
    let (mut s, mut fake, sink) = setup("visit-unverified");
    let original = fake.origin().expect("origin");
    assert_eq!(reason(&visit(&mut s)), Some(("SpaceUnsupported", None)));
    assert!(!s.holds_lease());
    assert_eq!(fake.origin().expect("after"), original);
    assert_eq!(sink.lines(), ["presence show", "presence hide"]);
}

#[test]
fn a_second_visit_after_a_user_switch_yields_without_posting_or_switching_back() {
    let (mut s, mut fake, sink) = setup("user-moved-on");
    visit(&mut s).expect("visit");
    let before = sink.len();
    fake.clock().advance(5000);
    assert_eq!(reason(&visit(&mut s)), Some(("UserIntervened", None)));
    assert!(!s.holds_lease());
    assert_eq!(fake.origin().expect("after").spaces["1"], "C");
    assert_eq!(&sink.lines()[before..], ["presence hide"]);
}

#[test]
fn stop_close_and_drop_return_once_before_hiding() {
    for end in [
        (|s: &mut Session| s.close().expect("nothing is down")) as fn(&mut Session),
        |s| {
            s.stop_path_stop(params(json!({})));
        },
        |_| {},
    ] {
        let (mut s, mut fake, sink) = setup("space-visit-restored");
        let original = fake.origin().expect("origin");
        visit(&mut s).expect("visit");
        end(&mut s);
        drop(s);
        assert_eq!(fake.origin().expect("after"), original);
        let lines = sink.lines();
        assert_eq!(
            lines
                .iter()
                .filter(|l| l.starts_with("restore_space"))
                .count(),
            1
        );
        assert!(lines.last().expect("hide").contains("presence hide"));
    }
}

#[test]
fn release_preserves_a_new_pointer_position_while_returning_to_the_original_space() {
    use omo_computer_core::backend::{Backend, InputEvent, Route, TaggedInput};
    use omo_computer_core::params::Point;

    let (mut s, mut fake, _) = setup("space-visit-restored");
    let mut expected = fake.origin().expect("original");
    visit(&mut s).expect("visit");
    let point = Point { x: 80.0, y: 90.0 };
    fake.post_input(
        &TaggedInput {
            event: InputEvent::PointerMove(point),
            tag: 0,
        },
        Route::ForegroundHid,
    )
    .expect("external pointer move");
    s.control_release();
    expected.pointer = Some(point);
    assert_eq!(fake.origin().expect("after"), expected);
}
