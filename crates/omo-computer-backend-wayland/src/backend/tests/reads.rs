//! What the backend offers, and what it refuses with nothing asked for.

use omo_computer_core::backend::InputEvent;
use omo_computer_core::capabilities::DeafReason;
use omo_computer_core::params::Button;

use super::*;

#[test]
fn no_foreground_and_no_keyboard_are_offered() {
    let mut rig = rig();
    let capabilities = rig.backend.capabilities();
    assert_eq!(capabilities.delivery_modes, []);
    assert_eq!(capabilities.input_modes, []);
    assert!(!capabilities.window_input.available);
    let why = capabilities.window_input.reason.as_deref();
    assert_eq!(why, Some("wayland_window_targeting"));
    assert!(!capabilities.background_window_input);
    assert!(rig.backend.foreground().is_none());
    assert_eq!(rig.calls(), Vec::<String>::new());
}

#[test]
fn a_desktop_without_a_portal_says_what_is_missing() {
    let script = Script {
        stop: Answer::Absent,
        screenshot: Answer::Absent,
        ..Script::default()
    };
    let capabilities = rig_with(script, true).backend.capabilities();
    let why = capabilities.capture.reason.as_deref();
    assert_eq!(why, Some("capture_unsupported"));
    let deaf = capabilities.stop_path.deaf_reason;
    assert_eq!(deaf, Some(DeafReason::PortalUnavailable));
    assert_eq!(capabilities.display_count, 2);
}

#[test]
fn a_desktop_that_takes_no_app_id_offers_no_stop_chord() {
    let script = Script {
        registry: Answer::No,
        ..Script::default()
    };
    let capabilities = rig_with(script, true).backend.capabilities();
    let deaf = capabilities.stop_path.deaf_reason;
    assert_eq!(deaf, Some(DeafReason::PortalUnavailable));
    assert!(capabilities.capture.available, "pictures need no app id");
}

#[test]
fn every_input_is_refused_with_nothing_asked() {
    let mut rig = rig();
    let window = Route::BackgroundWindow {
        window: NOTES.to_owned(),
    };
    let text = InputEvent::Text("a".to_owned());
    let press = InputEvent::Button {
        button: Button::Left,
        down: true,
    };
    for (event, route, expected) in [
        (text.clone(), window.clone(), NO_TARGETING),
        (text.clone(), Route::BackgroundPid { pid: 1 }, NO_TARGETING),
        (press.clone(), window, NO_TARGETING),
        (text, Route::ForegroundHid, NO_INPUT),
        (press, Route::ForegroundHid, NO_INPUT),
    ] {
        let input = TaggedInput { event, tag: 1 };
        assert_eq!(rig.backend.post_input(&input, route), Err(expected));
    }
    assert_eq!(rig.calls(), Vec::<String>::new());
}

#[test]
fn portal_keeps_the_primary_display_when_window_listing_fails() {
    use omo_computer_core::frame::DisplaySelector;
    use omo_computer_session::Session;

    let mut rig = rig();
    let mut backend = std::mem::replace(&mut rig.backend, WaylandBackend::with(None, None, None));
    backend.windows = Windows::new(None);
    assert!(backend.windows(&WindowFilter::default()).is_err());
    let mut session = Session::new(Box::new(backend));
    let plan = session.display_plan(&DisplaySelector::Active).unwrap();
    assert_eq!(plan.shown[0].id, LEFT.name);
}
