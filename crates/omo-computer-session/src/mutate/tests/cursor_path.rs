//! The path of the cursor on an overlay: what it is offered and when, and that the input waits for the
//! path and never for the overlay.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use omo_computer_backend_fake::{FakeBackend, RecordingSink};
use omo_computer_core::backend::cancel::Cancel;
use omo_computer_core::backend::cursor::{CursorSample, CursorSurface};
use omo_computer_core::backend::{BackendClock, Colour};
use omo_computer_core::params::Point;
use omo_computer_core::results::{CursorTraceAction, CursorTraceFrame};
use serde_json::{json, Value};

use super::landing::{click_at, setup_on, Times, FROM, VISIBLE};
use super::{params, wire, Run};
use crate::reservation::AFTER_REPORT_MS;
use crate::Session;

/// When an overlay shows what it was offered.
#[derive(Clone, Copy)]
enum Shows {
    AtOnce,
    /// It is still starting until the input is out.
    AfterTheInput,
    Never,
}

#[derive(Default)]
struct Seen {
    /// The host cancels the call when this many samples were offered.
    cancel_at: Option<(usize, Cancel)>,
    begun: Vec<Colour>,
    offered: Vec<(u64, CursorSample)>,
    waiting: Option<CursorSample>,
    cleared: u32,
}

#[derive(Clone)]
struct Screen(Arc<Mutex<Seen>>);

impl Screen {
    fn seen(&self) -> MutexGuard<'_, Seen> {
        self.0.lock().expect("screen")
    }
}

struct Overlay {
    screen: Screen,
    desktop: FakeBackend,
    sent: RecordingSink,
    shows: Shows,
}

impl CursorSurface for Overlay {
    fn begin(&mut self, colour: Colour) {
        self.screen.seen().begun.push(colour);
    }

    fn offer(&mut self, sample: &CursorSample) {
        let mut seen = self.screen.seen();
        assert!(seen.offered.len() < 1_000, "the path does not end");
        seen.offered.push((self.desktop.now_ms(), sample.clone()));
        seen.waiting = Some(sample.clone());
        if let Some((at, cancel)) = &seen.cancel_at {
            if seen.offered.len() == *at {
                cancel.request();
            }
        }
    }

    fn drawn(&mut self) -> Option<CursorTraceFrame> {
        let now = self.desktop.now_ms();
        let is_ready = match self.shows {
            Shows::AtOnce => true,
            Shows::AfterTheInput => !self.sent.is_empty(),
            Shows::Never => false,
        };
        let CursorSample {
            display,
            x,
            y,
            action,
        } = is_ready
            .then(|| self.screen.seen().waiting.take())
            .flatten()?;
        Some(CursorTraceFrame {
            t_ms: now,
            x,
            y,
            display,
            action,
        })
    }

    fn clear(&mut self) {
        self.screen.seen().cleared += 1;
    }
}

fn on_screen(run: &Run, fixture: &str, shows: Shows) -> (Session, Arc<Times>, Screen) {
    opened_with(run, fixture, json!({}), shows)
}

fn opened_with(
    run: &Run,
    fixture: &str,
    settings: Value,
    shows: Shows,
) -> (Session, Arc<Times>, Screen) {
    let sent = run.sink.clone();
    let screen = Screen(Arc::default());
    let own = screen.clone();
    let (session, times) = setup_on(run, fixture, settings, move |desktop| {
        Some(Box::new(Overlay {
            screen: own,
            desktop,
            sent,
            shows,
        }))
    });
    screen.seen().cleared = 0;
    (session, times, screen)
}

fn trace(session: &mut Session) -> Vec<CursorTraceFrame> {
    let id = session.funnel.control.token.holder().session_id.clone();
    let read = session.cursor_trace(params(json!({ "session": id })));
    read.expect("the open session's").frames
}

/// The click lands on desktop point 158, 130: the window starts at 100, 120.
#[test]
fn a_visible_click_is_led_there_and_goes_out_when_the_path_ends() {
    let run = Run::new();
    let (mut session, times, screen) = on_screen(&run, VISIBLE, Shows::AtOnce);
    session.click(click_at(58)).expect("click");
    assert_eq!(times.input.get(), Some(&317));
    let offered = screen.seen().offered.clone();
    assert!(!screen.seen().begun.is_empty());
    let (first, last) = (&offered[0], &offered[offered.len() - 1]);
    assert_eq!((first.0, first.1.x, first.1.y), (17, FROM.x, FROM.y));
    assert_eq!((last.0, last.1.x, last.1.y), (317, 158.0, 130.0));
    for pair in offered.windows(2) {
        assert!((1..=16).contains(&(pair[1].0 - pair[0].0)), "{pair:?}");
        assert!(pair[0].1.x <= pair[1].1.x, "{pair:?}");
    }
    let frames = trace(&mut session);
    assert_eq!(frames.len(), offered.len(), "each one was shown");
    assert!(frames.iter().all(|f| f.action == CursorTraceAction::Click));
}

#[test]
fn a_cancel_ends_the_path_where_it_is_and_nothing_is_sent() {
    let run = Run::new();
    let (mut session, times, screen) = on_screen(&run, VISIBLE, Shows::AtOnce);
    screen.seen().cancel_at = Some((3, session.cancel_handle()));
    let refused = session.click(click_at(58)).expect_err("cancelled");
    assert_eq!(wire(&refused).0, "Cancelled");
    assert_eq!((screen.seen().offered.len(), times.input.get()), (3, None));
}

#[test]
fn an_overlay_that_shows_nothing_neither_delays_nor_fails_the_input() {
    let run = Run::new();
    let (mut session, times, _screen) = on_screen(&run, VISIBLE, Shows::Never);
    session.click(click_at(58)).expect("click");
    assert_eq!(times.input.get(), Some(&317));
    assert!(trace(&mut session).is_empty(), "nothing was shown");
}

#[test]
fn an_overlay_that_starts_too_late_shows_where_the_path_ended() {
    let run = Run::new();
    let (mut session, times, _screen) = on_screen(&run, VISIBLE, Shows::AfterTheInput);
    session.click(click_at(58)).expect("click");
    assert_eq!(times.input.get(), Some(&317));
    let frames = trace(&mut session);
    assert_eq!(frames.iter().map(|f| f.x).collect::<Vec<_>>(), [158.0]);
}

#[test]
fn a_hidden_window_waits_for_nothing_and_leaves_the_mark_where_it_was() {
    let hidden = include_str!(
        "../../../../omo-computer-backend-fake/fixtures/v3-c6-hidden-click-does-not-wait.json"
    );
    let run = Run::new();
    let (mut session, times, screen) = on_screen(&run, hidden, Shows::AtOnce);
    session.click(click_at(58)).expect("click");
    assert_eq!(times.input.get(), Some(&17));
    assert!(screen.seen().offered.is_empty() && screen.seen().begun.is_empty());
}

#[test]
fn typing_changes_the_badge_where_the_mark_is_and_waits_for_nothing() {
    let run = Run::new();
    let (mut session, _times, screen) = on_screen(&run, VISIBLE, Shows::AtOnce);
    session.click(click_at(58)).expect("click");
    let landed = screen.seen().offered.last().expect("a path").1.clone();
    let before = screen.seen().offered.len();
    let typed = json!({ "target": "101", "text": "hello" });
    session.type_text(params(typed)).expect("type");
    let offered = screen.seen().offered[before..].to_vec();
    let [(_, badge)] = offered.as_slice() else {
        panic!("one sample: {offered:?}")
    };
    let expected = CursorSample {
        action: CursorTraceAction::Text,
        ..landed
    };
    assert_eq!(badge, &expected);
}

/// Two displays side by side, the right one at twice the scale. The path starts on the left one.
#[test]
fn a_sample_is_in_the_pixels_of_the_display_it_is_on() {
    let mut fixture: Value = serde_json::from_str(VISIBLE).expect("fixture");
    fixture["displays"][0]["width"] = json!(140);
    fixture["displays"][0]["pixelWidth"] = json!(140);
    let right = json!({"id":"2","name":"Right","x":140,"y":0,"width":660,"height":600,"scale":2,
        "pixelX":140,"pixelY":0,"pixelWidth":1320,"pixelHeight":1200,"isPrimary":false});
    let displays = fixture["displays"].as_array_mut().expect("displays");
    displays.push(right);
    let run = Run::new();
    let (mut session, _times, screen) = on_screen(&run, &fixture.to_string(), Shows::AtOnce);
    let at = click_at(58);
    session.click(at).expect("click");
    let offered = screen.seen().offered.clone();
    let spots: Vec<_> = offered
        .iter()
        .map(|(_, sample)| sample.display.as_str())
        .collect();
    assert_eq!((spots.first(), spots.last()), (Some(&"1"), Some(&"2")));
    assert_eq!((offered[0].1.x, offered[0].1.y), (FROM.x, FROM.y));
    let reported = session.cursor_reports().expect("feed").latest();
    let crate::presence::reports::CursorPlacement::Aim(Point { x, y }) =
        reported.expect("a report").placement
    else {
        panic!("the click was aimed")
    };
    let last = &offered.last().expect("a path").1;
    assert!((last.x - (x - 140.0) * 2.0).abs() < 1e-6, "{last:?}");
    assert!((last.y - y * 2.0).abs() < 1e-6, "{last:?}");
}

#[test]
fn a_user_who_hides_the_cursor_sees_none() {
    let run = Run::new();
    let hidden = json!({ "showCursor": false });
    let (mut session, times, screen) = opened_with(&run, VISIBLE, hidden, Shows::AtOnce);
    session.click(click_at(58)).expect("click");
    assert_eq!(times.input.get(), Some(&317), "the pace is the same");
    let seen = screen.seen();
    assert!(seen.begun.is_empty() && seen.offered.is_empty());
}

/// The host says nothing at the end of work that never needed the foreground.
#[test]
fn a_cursor_nobody_moves_goes_by_itself_unless_a_lease_needs_the_overlay() {
    for has_lease in [false, true] {
        let run = Run::new();
        let (session, _times, screen) = on_screen(&run, VISIBLE, Shows::AtOnce);
        let now = Arc::new(AtomicU64::new(1_000));
        let clock = Arc::clone(&now);
        let mut session = session.with_clock(Arc::new(move || clock.load(Ordering::SeqCst)));
        assert_eq!(session.expire_idle(), None, "there is no cursor yet");
        session.click(click_at(58)).expect("click");
        if has_lease {
            session.control_grant(params(json!({ "reason": "test" })));
            session.control_acquire().expect("lease");
        }
        now.fetch_add(AFTER_REPORT_MS - 1, Ordering::SeqCst);
        if !has_lease {
            assert_eq!(session.expire_idle(), Some(Duration::from_millis(1)));
        }
        assert_eq!(screen.seen().cleared, 0);
        now.fetch_add(1, Ordering::SeqCst);
        if has_lease {
            session.expire_cursor();
            assert_eq!(
                screen.seen().cleared,
                0,
                "its border is on the same overlay"
            );
            session.control_release();
        }
        session.expire_idle();
        assert_eq!(screen.seen().cleared, 1);
        assert_eq!(session.expire_idle(), None);
        assert_eq!(screen.seen().cleared, 1, "once");
    }
}

#[test]
fn the_cursor_goes_with_the_work() {
    let run = Run::new();
    let ends: [fn(&mut Session); 2] = [Session::control_revoke, |session| {
        session.close().expect("nothing is down");
    }];
    for end in ends {
        let (mut session, _times, screen) = on_screen(&run, VISIBLE, Shows::AtOnce);
        end(&mut session);
        assert_eq!(screen.seen().cleared, 1);
    }
}
