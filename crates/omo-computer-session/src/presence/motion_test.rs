//! Row 52's planner and its two shipped tables. Time is an input: every plan is sampled on a virtual
//! clock, nothing sleeps.

use serde_json::Value;

use super::super::look::{Action, CursorLook, LOOK_JSON};
use super::super::units::{InvalidDisplay, PixelPoint, PixelRect, Points, RefreshRate, Scale};
use super::{Display, MotionTable, Plan, Report, Travel, MOTION_JSON};

const PACKAGE: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../packages/omo-computer-tool");

fn package_file(name: &str) -> String {
    std::fs::read_to_string(format!("{PACKAGE}/{name}")).unwrap_or_else(|error| panic!("{name}: {error}"))
}

/// The test display's backing-pixel frame: 3000 x 2000 px, 1500 x 1000 pt at 2x.
const BOUNDS: PixelRect = PixelRect { left: 0.0, top: 0.0, right: 3_000.0, bottom: 2_000.0 };

/// A 2x display at 60 Hz: report positions are backing pixels, two per point.
fn display(reduced_motion: bool) -> Display {
    let scale = Scale::new(2.0).unwrap_or_else(|error| panic!("{error}"));
    let refresh = RefreshRate::new(60.0).unwrap_or_else(|error| panic!("{error}"));
    Display { scale, refresh, reduced_motion, bounds: BOUNDS }
}

/// The signed distance of `p` from the line `from -> to`, in points at 2x; positive is the left
/// of travel (screen up for a rightward move).
fn off_chord_pt(from: PixelPoint, to: PixelPoint, p: PixelPoint) -> f64 {
    let (dx, dy) = (to.x - from.x, to.y - from.y);
    ((p.x - from.x) * dy - (p.y - from.y) * dx) / dx.hypot(dy) / 2.0
}

/// How far along the chord `p` is, as a fraction of the chord.
fn along_chord(from: PixelPoint, to: PixelPoint, p: PixelPoint) -> f64 {
    let (dx, dy) = (to.x - from.x, to.y - from.y);
    ((p.x - from.x) * dx + (p.y - from.y) * dy) / (dx * dx + dy * dy)
}

fn at(x: f64, y: f64) -> PixelPoint {
    PixelPoint { x, y }
}

fn click(x: f64, y: f64, at_ms: f64) -> Report {
    Report { to: at(x, y), action: Action::Click, at_ms }
}

/// [ADP-65] the glide duration grows with the logarithm of the distance inside 150-450 ms.
#[test]
fn duration_grows_with_distance_and_stays_between_150_and_450_ms() {
    let table = MotionTable::shipped();
    let points = [0.0, 1.0, 16.0, 42.0, 100.0, 240.0, 600.0, 5_000.0, 1.0e6];
    let durations = points.map(|d| table.glide_ms(Points(d)));
    assert!(durations.windows(2).all(|pair| pair[0] <= pair[1]), "{durations:?}");
    assert!(durations.iter().all(|ms| (150.0..=450.0).contains(ms)), "{durations:?}");
    assert!((durations[0] - 150.0).abs() < 1e-9 && (durations[8] - 450.0).abs() < 1e-9, "{durations:?}");
    assert!((table.glide_ms(Points(42.0)) - (150.0 + 75.0 * (1.0 + 42.0 / 16.0_f64).log2())).abs() < 1e-9);
    assert!(table.glide_ms(Points(100.0)) > table.glide_ms(Points(42.0)));

    let plan = Plan::new(at(0.0, 0.0), &click(600.0, 0.0, 0.0), &display(false));
    assert_eq!(plan.travel, Travel::Glide { duration_ms: table.glide_ms(Points(300.0)) }, "600 px at 2x is 300 pt");
}

/// [ADP-65] [ADP-61] one shared planner: eased, monotone, and never a jump at 60 Hz.
#[test]
fn progress_is_monotone_and_no_two_consecutive_samples_at_60_hz_are_further_apart_than_40_percent_of_the_distance() {
    let from = at(10.0, 20.0);
    for (dx, dy) in [(86.0, 0.0), (0.0, 120.0), (300.0, 400.0), (1_000.0, -60.0), (-5_000.0, 3_000.0)] {
        let to = at(from.x + dx, from.y + dy);
        let plan = Plan::new(from, &click(to.x, to.y, 1_000.0), &display(false));
        let samples = plan.samples();
        let progress: Vec<f64> = samples.iter().map(|s| along_chord(from, to, s.position)).collect();
        assert!(matches!(plan.travel, Travel::Glide { .. }), "{dx},{dy}: {:?}", plan.travel);
        assert!(progress.len() >= 9, "{dx},{dy}: {} samples", progress.len());
        assert!(progress[0].abs() < 1e-9 && (progress[progress.len() - 1] - 1.0).abs() < 1e-9, "{progress:?}");
        assert!(progress.windows(2).all(|pair| pair[1] >= pair[0]), "{dx},{dy} not monotone: {progress:?}");
        let largest = progress.windows(2).map(|pair| pair[1] - pair[0]).fold(0.0, f64::max);
        assert!(largest <= 0.40, "{dx},{dy}: a {largest:.3} step");
        assert!(samples.iter().all(|s| (s.opacity - 1.0).abs() < 1e-9));
    }
}

/// [ADP-65] the newest report wins and the cursor carries on from where it is.
#[test]
fn newer_report_retargets_from_the_point_reached() {
    let first = Plan::new(at(0.0, 0.0), &click(1_200.0, 0.0, 0.0), &display(false));
    let reached = first.at(100.0).position;
    assert!(reached.x > 0.0 && reached.x < 1_200.0, "{reached:?}");

    let second = first.retarget(&click(1_200.0, 900.0, 100.0), &display(false));
    let samples = second.samples();
    assert_eq!(second.from, reached);
    assert_eq!(samples[0].position, reached);
    assert!((samples[0].at_ms - 100.0).abs() < 1e-9);
    assert_eq!(samples[samples.len() - 1].position, at(1_200.0, 900.0));
}

/// [C5] the path is a cubic arc off the chord by `bendRatio` of the distance, capped at
/// `bendMaxPt`, to the left of travel, and the same inputs draw the same path.
#[test]
fn arc_bends_left_of_travel_by_twelve_percent_capped_at_48_pt_and_is_deterministic() {
    let table = MotionTable::shipped();
    let from = at(1_500.0, 1_000.0);
    for (dx, dy) in [(200.0, 0.0), (0.0, -300.0), (500.0, 400.0), (-1_200.0, 700.0), (1_400.0, -900.0)] {
        let to = at(from.x + dx, from.y + dy);
        let plan = Plan::new(from, &click(to.x, to.y, 0.0), &display(false));
        let samples = plan.samples();
        assert_eq!(samples, Plan::new(from, &click(to.x, to.y, 0.0), &display(false)).samples());
        let span = plan.end_ms() - plan.start_ms;
        let fine = (0..=4_000).map(|i| plan.at(plan.start_ms + span * f64::from(i) / 4_000.0).position);
        let peak = fine.map(|p| off_chord_pt(from, to, p)).fold(f64::MIN, f64::max);
        let expected = (table.bend_ratio * dx.hypot(dy) / 2.0).min(table.bend_max_pt);
        assert!(peak > 0.0, "{dx},{dy}: the arc bends left of travel, peak {peak}");
        assert!(peak <= table.bend_max_pt + 1e-9, "{dx},{dy}: {peak} pt off the chord");
        assert!((peak - expected).abs() <= 0.05 * expected, "{dx},{dy}: peak {peak} pt, expected {expected}");
    }
}

/// [C5] an arc that would leave the display bends the other way; every sample stays on it.
#[test]
fn arc_that_would_leave_the_display_bends_the_other_way() {
    let (from, to) = (at(100.0, 10.0), at(1_100.0, 10.0));
    let plan = Plan::new(from, &click(to.x, to.y, 0.0), &display(false));
    let samples = plan.samples();
    assert!(samples.iter().all(|s| BOUNDS.contains(s.position)), "{samples:?}");
    let low = samples.iter().map(|s| off_chord_pt(from, to, s.position)).fold(f64::MAX, f64::min);
    assert!(low < -1.0, "bent right of travel (down the screen): {low}");
}

/// [C5] the cursor lands: its velocity is zero at the end and the last frame barely moves.
#[test]
fn glide_lands_at_zero_velocity() {
    let to = at(2_400.0, 1_500.0);
    let plan = Plan::new(at(100.0, 100.0), &click(to.x, to.y, 0.0), &display(false));
    let [vx, vy] = plan.velocity(plan.end_ms());
    assert!(vx.hypot(vy) < 1e-6, "{vx},{vy} px/ms at the end");
    let samples = plan.samples();
    let last = samples[samples.len() - 2].position.distance(to).0 / at(100.0, 100.0).distance(to).0;
    assert!(last < 0.002, "the last frame still covers {last} of the distance");
    assert_eq!(samples[samples.len() - 1].position, to);
}

/// [C5] a retarget mid-glide keeps the position and the velocity: the new path leaves the point
/// reached in the direction and at the speed the cursor was moving.
#[test]
fn retarget_mid_glide_is_velocity_continuous() {
    let first = Plan::new(at(100.0, 1_000.0), &click(1_600.0, 1_000.0, 0.0), &display(false));
    let turn_ms = 120.0;
    let second = first.retarget(&click(900.0, 1_800.0, turn_ms), &display(false));
    let frame = 1_000.0 / 60.0;
    assert_eq!(second.at(turn_ms).position, first.at(turn_ms).position);

    let [ax, ay] = first.velocity(turn_ms);
    let [bx, by] = second.velocity(turn_ms);
    let speed = ax.hypot(ay);
    assert!(speed > 1.0, "mid-glide speed {speed} px/ms");
    assert!((ax - bx).hypot(ay - by) <= 1e-6 * speed, "{ax},{ay} -> {bx},{by}");

    let diff = |plan: &Plan, a: f64, b: f64| {
        let (p, q) = (plan.at(a).position, plan.at(b).position);
        [(q.x - p.x) / frame, (q.y - p.y) / frame]
    };
    let [before_x, before_y] = diff(&first, turn_ms - frame, turn_ms);
    let [after_x, after_y] = diff(&second, turn_ms, turn_ms + frame);
    let jump = (after_x - before_x).hypot(after_y - before_y);
    assert!(jump <= 0.25 * speed, "one-frame velocity jumps {jump} px/ms at {speed} px/ms");

    let samples = second.samples();
    assert!(samples.iter().all(|s| BOUNDS.contains(s.position)));
    assert_eq!(samples[samples.len() - 1].position, at(900.0, 1_800.0));
    let [ex, ey] = second.velocity(second.end_ms());
    assert!(ex.hypot(ey) < 1e-6);
}

/// [C5] a retarget after the cursor has landed starts from rest on a fresh arc.
#[test]
fn retarget_after_landing_starts_from_rest() {
    let first = Plan::new(at(100.0, 1_000.0), &click(1_100.0, 1_000.0, 0.0), &display(false));
    let second = first.retarget(&click(1_100.0, 200.0, first.end_ms() + 50.0), &display(false));
    let [vx, vy] = second.velocity(second.start_ms);
    assert!(vx.hypot(vy) < 1e-9, "{vx},{vy}");
    assert_eq!(second, Plan::new(at(1_100.0, 1_000.0), &click(1_100.0, 200.0, first.end_ms() + 50.0), &display(false)));
}

/// [C5] the overlay never dims while the run is live: the look's run opacity is 1 and every glide
/// and placed sample draws at it. The idle values stay the desktop tile's.
#[test]
fn cursor_stays_fully_opaque_for_the_run() {
    let look = CursorLook::shipped();
    assert!((look.run_opacity - 1.0).abs() < 1e-12, "{}", look.run_opacity);
    assert!(look.idle_opacity < look.run_opacity);
    let glide = Plan::new(at(0.0, 500.0), &click(2_000.0, 900.0, 0.0), &display(false));
    let hop = Plan::new(at(0.0, 500.0), &click(10.0, 500.0, 0.0), &display(false));
    for sample in glide.samples().iter().chain(&hop.samples()).chain([&glide.at(60_000.0)]) {
        assert!((sample.opacity - look.run_opacity).abs() < 1e-12, "{sample:?}");
    }
}

/// [ADP-65] a hop inside the pointer's own footprint is placed, not glided.
#[test]
fn hop_under_one_cursor_box_draws_no_glide() {
    let from = at(100.0, 100.0);
    let footprint_px = CursorLook::shipped().footprint_pt * 2.0;
    let hop = Plan::new(from, &click(from.x + footprint_px - 2.0, from.y, 0.0), &display(false));
    let samples = hop.samples();
    assert_eq!(hop.travel, Travel::Place);
    assert_eq!(samples.len(), 1);
    assert_eq!(samples[0].position, at(from.x + footprint_px - 2.0, from.y));
    assert!((samples[0].opacity - 1.0).abs() < 1e-9);

    let glide = Plan::new(from, &click(from.x + footprint_px + 2.0, from.y, 0.0), &display(false));
    assert!(matches!(glide.travel, Travel::Glide { .. }), "{:?}", glide.travel);
}

/// [ADP-65] reduced motion: no position between the targets, one fade at the target.
#[test]
fn reduced_motion_fades_at_the_target() {
    let to = at(900.0, 500.0);
    let plan = Plan::new(at(0.0, 0.0), &click(to.x, to.y, 0.0), &display(true));
    let samples = plan.samples();
    assert_eq!(plan.travel, Travel::Fade { duration_ms: MotionTable::shipped().fade_ms });
    assert!(samples.len() >= 2);
    assert!(samples.iter().all(|s| s.position == to), "{samples:?}");
    assert!(samples[0].opacity.abs() < 1e-9 && (samples[samples.len() - 1].opacity - 1.0).abs() < 1e-9);
    assert!(samples.windows(2).all(|pair| pair[1].opacity >= pair[0].opacity));
}

/// The planner divides by the scale and steps by the frame time, so a display value that is not
/// a finite number above zero is refused where the display is parsed.
#[test]
fn display_refuses_a_scale_or_refresh_rate_that_is_not_finite_and_above_zero() {
    for bad in [0.0, -60.0, f64::NAN, f64::INFINITY] {
        assert_eq!(RefreshRate::new(bad).map_err(|error| error.to_string()), Err(InvalidDisplay::RefreshRate(bad).to_string()));
        assert_eq!(Scale::new(bad).map_err(|error| error.to_string()), Err(InvalidDisplay::Scale(bad).to_string()));
    }
    assert!(RefreshRate::new(120.0).is_ok() && Scale::new(1.5).is_ok());
}

fn generated_literal(module: &str, name: &str) -> Value {
    let marker = format!("export const {name} = ");
    let start = module.find(&marker).map(|at| at + marker.len()).unwrap_or_else(|| panic!("{name} missing"));
    let end = module.rfind(" as const").unwrap_or_else(|| panic!("{name} is not `as const`"));
    serde_json::from_str(&module[start..end]).unwrap_or_else(|error| panic!("{name}: {error}"))
}

#[test]
fn generated_typescript_table_equals_the_json_table() {
    for (module, name, table) in [
        ("src/cursor-motion.generated.ts", "CURSOR_MOTION", MOTION_JSON),
        ("src/cursor-look.generated.ts", "CURSOR_LOOK", LOOK_JSON),
    ] {
        let crate_table: Value = serde_json::from_str(table).unwrap_or_else(|error| panic!("{name}: {error}"));
        assert_eq!(generated_literal(&package_file(module), name), crate_table, "{module}");
    }
}

/// The shipped table keeps the bounds ordered and every easing control point in `0..=1`, which
/// is what makes the eased progress monotone.
#[test]
fn packaged_motion_table_is_byte_equal_to_the_crate_table() {
    assert_eq!(package_file("cursor-motion.json"), MOTION_JSON);
    let table = MotionTable::shipped();
    assert!(table.min_ms <= table.base_ms && table.base_ms <= table.max_ms, "{table:?}");
    for easing in [table.easing, table.retarget_easing] {
        assert!(easing.iter().all(|c| (0.0..=1.0).contains(c)), "{easing:?}");
        assert!(easing[2].abs() < 1e-12 && (easing[3] - 1.0).abs() < 1e-12, "{easing:?} must land at zero slope");
    }
    assert!(table.easing[1].abs() < 1e-12, "{:?} must start from rest", table.easing);
    assert!((table.retarget_easing[0] - table.retarget_easing[1]).abs() < 1e-12, "{:?} starts at slope 1", table.retarget_easing);
}

/// [ADP-61] one look: a badge for every word of the action vocabulary, and four distinct
/// session colours a renderer can draw without a theme.
#[test]
fn packaged_cursor_look_is_byte_equal_to_the_crate_description() {
    assert_eq!(package_file("cursor-look.json"), LOOK_JSON);
    let look = CursorLook::shipped();
    assert_eq!(look.badges, Action::ALL);
    let hex = |c: &String| c.len() == 7 && c.starts_with('#') && c[1..].chars().all(|d| d.is_ascii_hexdigit());
    assert!(look.session_colours.iter().all(hex), "{:?}", look.session_colours);
    let mut distinct = look.session_colours.to_vec();
    distinct.sort();
    distinct.dedup();
    assert_eq!(distinct.len(), look.session_colours.len(), "{:?}", look.session_colours);
}
