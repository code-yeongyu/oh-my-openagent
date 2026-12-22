//! Whose word counts on what covers a point.

use omo_computer_core::backend::Refusal;
use omo_computer_core::error::{EngineCode, Reason};
use omo_computer_core::listing::Placement;

use super::kit::{at, click, route, window, BODY, PID, TARGET};
use crate::pointer::occlusion::covered;
use crate::pointer::seam::Target;

const SHEET: u32 = 102;
const FOREIGN: u32 = 900;

#[test]
fn another_space_uses_only_the_apps_own_opinion() {
    let sibling = window(SHEET, PID);
    let foreign = window(FOREIGN, PID + 1);
    use Placement::{Current, Other, Unknown};
    // (placement, the app's hit test, a window above the target on this screen, covered)
    let table = [
        (Current, Some(TARGET), None, false),
        (Current, Some(SHEET), None, true),
        (Current, Some(TARGET), Some(&sibling), false),
        (Current, None, Some(&sibling), true),
        (Current, None, Some(&foreign), false),
        (Other, Some(TARGET), Some(&sibling), false),
        (Other, Some(SHEET), None, true),
        (Other, None, Some(&sibling), false),
        (Other, None, Some(&foreign), false),
        (Unknown, Some(SHEET), None, true),
        (Unknown, None, Some(&sibling), false),
        (Unknown, None, None, false),
    ];
    let target = Target {
        number: TARGET,
        pid: PID,
        process_start: 7,
        bounds: window(TARGET, PID).bounds,
    };
    for (placement, app, above, expected) in table {
        let mut windows = vec![window(TARGET, PID)];
        windows.splice(0..0, above.cloned());
        let case = format!(
            "{placement:?} app={app:?} above={:?}",
            above.map(|w| w.number)
        );
        assert_eq!(
            covered(placement, app, &windows, &target, BODY),
            expected,
            "{case}"
        );
    }
}

#[test]
fn one_window_of_the_app_among_others_above_covers_the_point() {
    let target = Target {
        number: TARGET,
        pid: PID,
        process_start: 7,
        bounds: window(TARGET, PID).bounds,
    };
    let foreign = window(FOREIGN, PID + 1);
    let sheet = window(SHEET, PID);
    let mut hidden = sheet.clone();
    hidden.on_screen = false;
    let mut beside = sheet.clone();
    beside.bounds.x += 1_000.0;
    for (own, expected) in [(sheet, true), (hidden, false), (beside, false)] {
        let windows = [foreign.clone(), own.clone(), window(TARGET, PID)];
        let seen = covered(Placement::Current, None, &windows, &target, BODY);
        assert_eq!(seen, expected, "{own:?}");
    }
}

#[test]
fn a_covered_point_is_refused_with_nothing_sent() {
    let mut pointer = route();
    pointer.os_mut().app_window = Some(SHEET);
    let refusal = Refusal::new(EngineCode::BackgroundUnavailable, Reason::MultiWindow);
    assert_eq!(
        click(&mut pointer, &at(Placement::Current), BODY),
        Err(refusal)
    );
    assert!(pointer.os().delivered.is_empty());
}
