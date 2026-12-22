use omo_computer_core::backend::foreground::Foreground;
use omo_computer_core::error::EngineCode;

use super::kit::FakeDesk;
use super::stage::{
    lease, managed, point, D1, D2, DESKTOP, FULL_SCREEN, HOME, HOME_PID, SIDE, TITLE_BAR,
};

#[test]
fn the_origin_names_the_key_window_and_every_displays_space() {
    let mut desk = FakeDesk::new();
    let displays = desk.displays.as_mut().expect("displays");
    displays.push(managed(D2, SIDE, &[SIDE]));
    let origin = lease(desk).origin().expect("origin");
    let front = origin.front_window.expect("a front window");
    assert_eq!(front, HOME.to_string(), "not its title bar");
    assert_eq!(origin.key_pid, Some(HOME_PID));
    assert_eq!(origin.pointer, Some(point(5.0)));
    let spaces: Vec<_> = origin.spaces.iter().map(|(d, s)| (&**d, &**s)).collect();
    assert_eq!(spaces, [(D1, "9"), (D2, "7")]);
}

#[test]
fn the_front_most_window_stands_in_when_accessibility_names_none() {
    let mut desk = FakeDesk::new();
    desk.key.clear();
    desk.close(TITLE_BAR);
    // A floating panel of the application is no window to return to.
    desk.add(95, HOME_PID, &[FULL_SCREEN]);
    desk.windows.rotate_right(1);
    desk.windows[0].layer = 3;
    let origin = lease(desk).origin().expect("origin");
    assert_eq!(origin.front_window, Some(HOME.to_string()));
}

#[test]
fn a_front_application_with_no_window_here_has_no_front_window() {
    let mut desk = FakeDesk::new();
    desk.close(TITLE_BAR);
    desk.members.insert(HOME, vec![DESKTOP]);
    let origin = lease(desk).origin().expect("origin");
    assert_eq!(
        (origin.front_window, origin.key_pid),
        (None, Some(HOME_PID))
    );
}

#[test]
fn a_desktop_that_does_not_say_what_it_shows_is_no_origin() {
    let mut unread = managed(D2, SIDE, &[SIDE]);
    unread.1.current = None;
    let known = managed(D1, FULL_SCREEN, &[DESKTOP, FULL_SCREEN]);
    for displays in [None, Some(vec![known, unread])] {
        let mut desk = FakeDesk::new();
        desk.displays = displays;
        let refused = lease(desk).origin().expect_err("no origin");
        assert_eq!(refused.code, EngineCode::SpaceUnsupported);
    }
}
