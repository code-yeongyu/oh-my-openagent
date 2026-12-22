//! The agent's cursor on the overlay.

use std::sync::atomic::Ordering;

use omo_computer_core::backend::{Backend, Colour};
use omo_computer_core::listing::Placement;
use omo_computer_session::{Refused, Session};
use serde_json::json;

use super::acts::working;
use super::kit::{assembled, WINDOW};
use super::stop::params;

fn click(session: &mut Session, (x, y): (u32, u32)) -> Result<(), Refused> {
    let target = WINDOW.to_string();
    let frame = session.capture_frame(&target, true, None).expect("frame");
    let click = json!({ "target": target, "x": x, "y": y, "frameId": frame.frame_id });
    session.click(params(click)).map(drop)
}

/// A background click shows the agent's path on the overlay, without the border of a lease.
#[test]
fn a_background_click_leads_the_mark_to_its_point_and_a_dead_overlay_does_not_stop_it() {
    let (mut session, mac, _home) = working(|_, _| {});
    click(&mut session, (50, 100)).expect("clicked");
    let first = mac.marks().clone();
    assert!(first[0].starts_with("start #"), "{first:?}");
    assert!(first[1..].iter().all(|mark| mark.starts_with("draw 1 ")));
    click(&mut session, (300, 200)).expect("clicked");
    let marks = mac.marks()[first.len()..].to_vec();
    let spot = |mark: Option<&String>| -> Vec<f64> {
        let numbers = mark.expect("a sample").split(' ').skip(2);
        numbers.map(|n| n.parse().expect("a number")).collect()
    };
    let jump = spot(marks.first())
        .iter()
        .zip(spot(first.last()))
        .map(|(now, before)| (now - before).abs())
        .fold(0.0, f64::max);
    assert!(jump < 1.0, "it leaves from where it was: {jump}");
    assert!(marks.len() > 3, "a path and not a jump: {marks:?}");
    assert!(!mac.marks().iter().any(|mark| mark == "show"), "no lease");

    mac.overlay_is_up.store(false, Ordering::SeqCst);
    click(&mut session, (50, 100)).expect("the input does not need it");
    let starts = mac
        .marks()
        .iter()
        .filter(|m| m.starts_with("start"))
        .count();
    assert_eq!(starts, 2, "the next path starts another");
}

/// Else a lease would go on although its border is gone.
#[test]
fn a_path_does_not_replace_the_overlay_a_lease_lost() {
    let (mut backend, _guard, mac) = assembled(Placement::Current);
    let colour = Colour::parse("#7f22fe").expect("a colour");
    let mut border = backend.presence().expect("an overlay");
    border.set_colour(colour);
    border.show().expect("shown");
    mac.overlay_is_up.store(false, Ordering::SeqCst);
    backend.cursor().expect("a surface").begin(colour);
    assert!(!border.is_up());
    border.hide().expect("gone");
    backend.cursor().expect("a surface").begin(colour);
    assert!(border.is_up(), "no lease needs the lost one any more");
}
