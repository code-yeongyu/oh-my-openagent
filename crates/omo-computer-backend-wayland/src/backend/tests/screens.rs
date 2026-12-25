//! The displays, and the border around them.

use omo_computer_core::backend::PRESENCE_UNAVAILABLE;

use super::*;
use crate::peers::compositor::Mark;

type Change = (&'static str, fn(&Compositor));

const WIDE: Screen = Screen {
    size: (320, 200),
    ..LEFT
};

#[test]
fn the_border_is_on_every_display_above_everything_and_in_nobodys_way() {
    let mut rig = rig();
    let mut border = rig.show_border();
    let glass = rig.compositor.glass.lock();
    let mut sizes: Vec<_> = glass
        .marks
        .iter()
        .map(|mark| (mark.screen.as_str(), mark.size))
        .collect();
    sizes.sort_unstable();
    let expected = [
        ("DP-1", (4, 100)),
        ("DP-1", (4, 100)),
        ("DP-1", (160, 4)),
        ("DP-1", (160, 4)),
        ("HDMI-1", (4, 90)),
        ("HDMI-1", (4, 90)),
        ("HDMI-1", (120, 4)),
        ("HDMI-1", (120, 4)),
    ];
    assert_eq!(sizes, expected);
    let harmless = |mark: &Mark| {
        mark.overlay
            && mark.click_through
            && !mark.takes_keys
            && mark.exclusive == -1
            && mark.pixels == Some(0xff15_5dfc)
    };
    assert!(glass.marks.iter().all(harmless), "{:?}", glass.marks);
    drop(glass);
    border.hide().expect("hidden");
    rig.the_border_is_gone();
}

#[test]
fn a_border_the_compositor_does_not_show_is_refused_and_taken_down() {
    let mut rig = rig();
    rig.compositor
        .glass
        .change(|glass| glass.never_shows = true);
    let mut border = rig.backend.presence().expect("a border");
    assert_eq!(border.show(), Err(PRESENCE_UNAVAILABLE));
    rig.the_border_is_gone();
    assert!(rig_with(Script::default(), false)
        .backend
        .presence()
        .is_none());
}

#[test]
fn a_border_that_no_longer_goes_around_every_display_comes_down() {
    let ways: [Change; 2] = [
        ("a strip closed", Compositor::close_marks),
        ("another display size", |compositor| compositor.resize(WIDE)),
    ];
    for (name, change) in ways {
        let mut rig = rig();
        let _border = rig.show_border();
        change(&rig.compositor);
        // With no call from the session.
        drop(
            rig.compositor
                .glass
                .wait(name, |glass| glass.marks.is_empty()),
        );
    }
}

#[test]
fn a_changed_display_is_one_epoch_change_and_a_new_layout() {
    let mut rig = rig();
    let before = rig.backend.displays().expect("displays");
    let sizes = |displays: &[DisplayInfo]| -> Vec<_> {
        let size = |d: &DisplayInfo| (d.id.clone(), d.bounds.x, d.bounds.width, d.scale);
        displays.iter().map(size).collect()
    };
    let (left, right) = ("DP-1".to_owned(), "HDMI-1".to_owned());
    let expected = [(left, 0.0, 160.0, 2.0), (right, 160.0, 120.0, 1.0)];
    assert_eq!(sizes(&before), expected);
    assert_eq!(rig.backend.epoch_source().next_change(), Ok(None));
    rig.compositor.resize(WIDE);
    rig.hears("the change", |shared| shared.screen_changed);
    let mut source = rig.backend.epoch_source();
    let change = source.next_change().expect("read").expect("changed");
    assert_eq!(change.reason, "display");
    assert_eq!(rig.backend.epoch_source().next_change(), Ok(None));
    let now = rig.backend.displays().expect("displays");
    assert_eq!((now[0].bounds.width, now[0].scale), (320.0, 1.0));
}
