//! Whose word counts on what covers a point.

use omo_computer_core::backend::Refusal;
use omo_computer_core::error::{EngineCode, Reason};
use omo_computer_core::listing::Placement;

use super::kit::{at, click, route, window, BODY, PID, TARGET};

const SHEET: u32 = 102;
const FOREIGN: u32 = 900;

#[test]
fn another_space_uses_only_the_apps_own_opinion() {
    let covered = Err(Refusal::new(
        EngineCode::BackgroundUnavailable,
        Reason::MultiWindow,
    ));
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
    for (placement, app, above, refused) in table {
        let mut pointer = route();
        let os = pointer.os_mut();
        os.app_window = app;
        os.windows[0].on_screen = placement == Current;
        os.windows.splice(0..0, above.cloned());
        let sent = click(&mut pointer, &at(placement), BODY);
        let case = format!(
            "{placement:?} app={app:?} above={:?}",
            above.map(|w| w.number)
        );
        if refused {
            assert_eq!(sent, covered, "{case}");
            assert!(pointer.os().delivered.is_empty(), "{case}");
        } else {
            assert_eq!(sent, Ok(()), "{case}");
        }
    }
}
