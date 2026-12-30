use std::sync::{Arc, OnceLock};

use omo_computer_backend_fake::{FakeBackend, FakeClock, FakeScenario, Persona, StopPathScript};
use omo_computer_core::backend::cursor::CursorSurface;
use omo_computer_core::backend::{Backend, BackendClock};
use omo_computer_core::params::Point;
use serde_json::json;

use super::{params, wire, Probe, Run};
use crate::presence::look::Action;
use crate::presence::reports::{CursorPlacement, CursorReports};
use crate::Session;

pub(super) const VISIBLE: &str =
    include_str!("../../../../omo-computer-backend-fake/fixtures/v3-c6-visible-click-waits.json");
pub(super) const FROM: Point = Point { x: 110.0, y: 130.0 };

#[derive(Default)]
pub(super) struct Times {
    feed: OnceLock<CursorReports>,
    report: OnceLock<u64>,
    pub(super) input: OnceLock<u64>,
}

struct ObservedClock {
    fake: FakeBackend,
    times: Arc<Times>,
}

impl BackendClock for ObservedClock {
    fn now_ms(&self) -> u64 {
        self.fake.now_ms()
    }

    fn wait_ms(&self, ms: u64) {
        let report = self.times.feed.get().and_then(CursorReports::latest);
        let Some(CursorPlacement::Aim(to)) = report.map(|r| r.placement) else {
            panic!("wait without a visible report");
        };
        assert_ne!(to, FROM, "new aim must be published before waiting");
        self.times.report.get_or_init(|| self.now_ms());
        self.fake.wait_ms(ms);
    }
}

fn setup(run: &Run, fixture: &str) -> (Session, Arc<Times>) {
    setup_on(run, fixture, json!({}), |_| None)
}

/// `settings` opens the session and `screen` makes the overlay, given the desktop whose clock it reads.
pub(super) fn setup_on(
    run: &Run,
    fixture: &str,
    settings: serde_json::Value,
    screen: impl FnOnce(FakeBackend) -> Option<Box<dyn CursorSurface + Send>>,
) -> (Session, Arc<Times>) {
    let times = Arc::new(Times::default());
    let sent = times.clone();
    let fake = FakeBackend::with_parts(
        FakeScenario::from_json(fixture).expect("scenario"),
        FakeClock::from_seam(Some("17")).expect("clock"),
        run.sink.clone(),
    )
    .with_persona(Persona::Macos)
    .with_stop_path(StopPathScript::Live);
    let screen = screen(fake.handle());
    let clock = ObservedClock {
        fake: fake.handle(),
        times: times.clone(),
    };
    let mut backend = Probe::new(
        fake,
        Box::new(move |inner, event, route| {
            sent.input.get_or_init(|| inner.now_ms());
            inner.post_input(event, route)
        }),
    );
    backend.clock = Some(Box::new(clock));
    backend.cursor = screen;
    let mut session = Session::for_roots(Box::new(backend), &run.roots());
    let mut opening = settings;
    opening["reportMode"] = json!("object");
    session.open(params(opening)).expect("open");
    session.stop_path_start(params(json!({})));
    session.capture_frame("101", true, None).expect("frame");
    // Seed an existing aim without sending a prior click or creating a marker.
    session
        .opened
        .as_mut()
        .and_then(|open| open.cursor.as_mut())
        .expect("publisher")
        .offer(Action::Click, Some(FROM));
    assert!(times
        .feed
        .set(session.cursor_reports().expect("feed"))
        .is_ok());
    (session, times)
}

pub(super) fn click_at(x: u32) -> omo_computer_core::params::ClickParams {
    params(json!({"target":"101","x":x,"y":10,"callId":"landing"}))
}

#[test]
fn visible_click_waits() {
    for (x, duration) in [(58, 300), (122, 375), (52, 290), (51, 0)] {
        let run = Run::new();
        let (mut session, times) = setup(&run, VISIBLE);
        session.click(click_at(x)).expect("click");
        let report_ms = times.report.get().copied().unwrap_or(17);
        assert_eq!(times.input.get(), Some(&(report_ms + duration)), "x={x}");
        assert_eq!(times.report.get().is_some(), duration > 0);
    }
}

#[test]
fn legacy_clicks_never_advance_the_clock() {
    let run = Run::new();
    let fake = run.fake_of(VISIBLE, Persona::Macos);
    let clock = fake.clock();
    let mut session = run.session(Box::new(fake));
    session.click(super::click("first")).expect("first click");
    session.click(click_at(58)).expect("48 pt away");
    assert_eq!(clock.now_ms(), 0);
    assert_eq!(run.sink.len(), 6);
}

#[test]
fn hidden_click_does_not_wait() {
    let fixture = include_str!(
        "../../../../omo-computer-backend-fake/fixtures/v3-c6-hidden-click-does-not-wait.json"
    );
    for target in ["102", "101"] {
        let run = Run::new();
        let (mut session, times) = setup(&run, fixture);
        session.capture_frame(target, true, None).expect("frame");
        let mut click = click_at(58);
        click.target = Some(target.to_owned());
        session.click(click).expect("background click");
        assert_eq!(times.input.get(), Some(&17), "{target}");
        let reports = session.cursor_reports().expect("feed");
        assert_eq!(
            reports.latest().expect("report").placement,
            CursorPlacement::BadgeOnly(Some(FROM)),
            "{target}"
        );
    }
}

#[test]
fn reduced_motion_waits_for_the_fade() {
    let run = Run::new();
    let mut fixture: serde_json::Value = serde_json::from_str(VISIBLE).expect("fixture");
    fixture["reduced_motion"] = json!(true);
    let (mut session, times) = setup(&run, &fixture.to_string());
    session.click(click_at(58)).expect("click");
    assert_eq!(times.input.get(), Some(&167));
}

#[test]
fn typing_skips_the_wait() {
    let run = Run::new();
    let (mut session, times) = setup(&run, VISIBLE);
    session
        .type_text(params(json!({"target":"101","text":"hello"})))
        .expect("type");
    assert_eq!(times.input.get(), Some(&17));
}

#[test]
fn user_input_early_in_the_glide_prevents_delivery() {
    let run = Run::new();
    let mut fixture: serde_json::Value = serde_json::from_str(VISIBLE).expect("fixture");
    fixture["user_input_timeline"] = json!([{"t_ms":100,"pid":4242,"kind":"key"}]);
    let (mut session, _) = setup(&run, &fixture.to_string());
    let result = session.click(click_at(58));
    assert!(!run.marker_file().exists());
    assert!(run.sink.is_empty());
    assert_eq!(wire(&result.expect_err("yield")).0, "UserIntervened");
}

#[test]
fn stop_during_glide() {
    let run = Run::new();
    let fixture =
        include_str!("../../../../omo-computer-backend-fake/fixtures/v3-c6-stop-during-glide.json");
    let (mut session, _) = setup(&run, fixture);
    let result = session.click(click_at(58));
    assert!(!run.marker_file().exists(), "marker written during glide");
    assert!(run.sink.is_empty(), "sent input: {:?}", run.sink.lines());
    assert_eq!(wire(&result.expect_err("stopped")).0, "Suspended");
    assert_eq!(session.backend.clock().expect("clock").now_ms(), 317);
}
