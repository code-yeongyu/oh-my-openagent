//! What a click sends, and when.

use super::super::server::{Hit, RootPoint};
use super::*;

#[test]
fn a_click_reaches_the_widget_at_the_same_pixel_at_both_scales() {
    for (scale, x, y) in [
        (1.0, 341.0, 217.0),
        (2.0, 170.5, 108.5),
        (1.5, 341.0 / 1.5, 217.0 / 1.5),
    ] {
        let mut rig = Rig::at_scale(scale);
        assert_eq!(rig.click(x, y), Ok(SENT), "scale {scale}");
        let expected = Click {
            hit: Hit {
                window: BUTTON,
                local: RootPoint { x: 41, y: 17 },
            },
            root: RootPoint { x: 341, y: 217 },
            button: 1,
        };
        assert_eq!(rig.clicks(), [expected], "scale {scale}");
    }
}

#[test]
fn nothing_is_sent_until_the_release_completes_the_click() {
    let mut rig = Rig::at_scale(1.0);
    assert_eq!(rig.post(aim()), Ok(HELD));
    assert_eq!(rig.post(button(true)), Ok(HELD));
    assert!(
        rig.clicks().is_empty(),
        "a call that ends here leaves no pressed button"
    );
    assert_eq!(rig.post(button(false)), Ok(SENT));
    assert_eq!(rig.clicks().len(), 1);
}

#[test]
fn a_press_abandoned_by_a_stopped_call_is_never_finished_by_the_next_one() {
    let mut rig = Rig::at_scale(1.0);
    rig.post(aim()).expect("aim");
    rig.post(button(true)).expect("press");
    rig.post(aim()).expect("the next call aims again");
    assert_eq!(rig.post(button(false)), Err(background(Reason::PointerHw)));
    assert!(rig.clicks().is_empty());
}

#[test]
fn a_double_click_is_two_whole_clicks() {
    let mut rig = Rig::at_scale(1.0);
    rig.click(310.0, 220.0).expect("first");
    rig.post(button(true)).expect("second press");
    assert_eq!(rig.post(button(false)), Ok(SENT));
    assert_eq!(rig.clicks().len(), 2);
}

#[test]
fn a_click_the_server_refuses_is_a_failed_input() {
    let mut rig = Rig::at_scale(1.0);
    rig.post(aim()).expect("aim");
    rig.post(button(true)).expect("press");
    rig.server.scene().refuses = true;
    assert_eq!(
        rig.post(button(false)),
        Err(Refusal::bare(EngineCode::InputFailed))
    );
}
