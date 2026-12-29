//! C5: measure the rendered positions on a virtual clock, independently of the planner's derivative.

use super::super::PixelRect;
use super::{at, click, display, PixelPoint, Plan, RefreshRate};

fn step(plan: &Plan, start: f64, dt: f64) -> PixelPoint {
    let a = plan.at(start).position;
    let b = plan.at(start + dt).position;
    at((b.x - a.x) / dt, (b.y - a.y) / dt)
}

#[test]
fn sample_sheet_bows_left_with_bounded_monotone_progress_and_lands_at_rest() {
    for hz in [60.0, 120.0, 144.0] {
        let mut screen = display(false);
        screen.refresh = RefreshRate::new(hz).unwrap_or_else(|error| panic!("{error}"));
        let from = at(300.0, 700.0);
        for (dx, dy) in [(84.0, 0.0), (0.0, -240.0), (300.0, 400.0), (-900.0, -950.0)] {
            let report = click(from.x + dx, from.y + dy, 1234.5);
            let plan = Plan::new(from, &report, &screen);
            let length = dx.hypot(dy);
            let mut previous = 0.0;
            let mut peak = 0.0_f64;
            let frames = plan.samples();
            for frame in &frames {
                let x = frame.position.x - from.x;
                let y = frame.position.y - from.y;
                let along = (x * dx + y * dy) / length;
                let bend = (x * dy - y * dx) / length;
                assert!(along >= previous - 1e-9 && along <= length + 1e-9);
                assert!((-1e-9..=96.0 + 1e-9).contains(&bend));
                assert!((frame.opacity - 1.0).abs() < 1e-12);
                previous = along;
                peak = peak.max(bend);
            }
            let end = plan.end_ms();
            let last_speed = step(&plan, end, -0.001).distance(at(0.0, 0.0)).0;
            println!("{hz} Hz {length:.1} px: {} frames, {:.2} ms, bend {peak:.2} px, final {last_speed:.7} px/ms", frames.len(), end - report.at_ms);
            let expected = (0.12 * length).min(96.0); // 48 pt at 2x
            assert!((peak - expected).abs() < expected * 0.05, "peak {peak}");
            assert!(last_speed < 1e-5);
            assert_eq!(plan.at(end).position, report.to);
            assert_eq!(plan.at(end + 1_000.0).position, report.to);
            assert!((plan.at(end + 1_000.0).opacity - 1.0).abs() < 1e-12);
        }
    }
}

fn assert_join(first: &Plan, next: &Plan) {
    let time = next.start_ms;
    assert_eq!(first.at(time).position, next.at(time).position);
    let incoming = step(first, time, -0.0001);
    let outgoing = step(next, time, 0.0001);
    let error = incoming.distance(outgoing).0;
    println!("join {time} ms: {incoming:?} -> {outgoing:?}, error {error:.7} px/ms");
    assert!(incoming.distance(at(0.0, 0.0)).0 > 0.01);
    assert!(error < 0.001, "velocity jump: {error} px/ms");
    assert_eq!(next.at(next.end_ms()).position, next.to);
    assert!(step(next, next.end_ms(), -0.001).distance(at(0.0, 0.0)).0 < 1e-5);
}

#[test]
fn successive_reports_preserve_both_velocity_components_even_on_a_short_reversal() {
    let screen = display(false);
    let first = Plan::new(at(100.0, 1000.0), &click(1600.0, 1000.0, 0.0), &screen);
    let turn = first.retarget(&click(900.0, 1800.0, 120.0), &screen);
    assert_join(&first, &turn);
    let frame = screen.refresh.frame_ms();
    let before = step(&first, 120.0, -frame);
    let after = step(&turn, 120.0, frame);
    let jump = before.distance(after).0 / step(&first, 120.0, -0.0001).distance(at(0.0, 0.0)).0;
    println!("60 Hz turn: relative velocity change {jump:.4}");
    assert!(jump <= 0.25, "one-frame velocity change: {jump}");
    let mid = turn.at(153.5).position;
    let reverse = turn.retarget(&click(mid.x - 5.0, mid.y - 10.0, 153.5), &screen);
    assert_join(&turn, &reverse);
    let stop = turn.retarget(&click(mid.x, mid.y, 153.5), &screen);
    assert_join(&turn, &stop);
    assert!(stop
        .samples()
        .iter()
        .all(|s| mid.distance(s.position).0 <= 1.0));
    let reduced = turn.retarget(&click(mid.x + 400.0, mid.y, 153.5), &display(true));
    assert!(reduced.samples().iter().all(|s| s.position == reduced.to));
    let after = click(100.0, 200.0, reverse.end_ms() + 1.0);
    assert_eq!(
        reverse.retarget(&after, &screen),
        Plan::new(reverse.to, &after, &screen)
    );
}

#[test]
fn edge_turns_stay_on_the_display_without_clipping_the_incoming_velocity() {
    let bounds = PixelRect {
        min: at(-1000.0, 0.0),
        max: at(0.0, 600.0),
    };
    let screen = display(false);
    let first = Plan::new(at(-950.0, 1.0), &click(0.0, 1.0, 0.0), &screen).bounded_by(bounds);
    let frames = first.samples();
    assert!(frames.iter().all(|s| bounds.contains(s.position)));
    assert!(frames.iter().any(|s| s.position.y > 90.0));
    for time in [70.0, 180.0, 350.0] {
        let turn = first.retarget(&click(0.0, 590.0, time), &screen);
        assert_join(&first, &turn);
        assert!(turn.samples().iter().all(|s| bounds.contains(s.position)));
    }
}
