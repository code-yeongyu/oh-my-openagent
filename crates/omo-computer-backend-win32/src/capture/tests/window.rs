//! The window ladder: WGC, the `PrintWindow` floor and its black-frame refusal, and the
//! elevated window that has no floor.

use omo_computer_core::capabilities::CaptureRoute;
use omo_computer_core::error::{EngineCode, Reason};

use super::kit::{
    bright_rows, refused, shoot, solid, window_target, ScriptedOs, BLUE, CLEAR, DARK, FRAME, GRAY,
    WINDOW,
};
use crate::capture::types::CaptureFault;

#[test]
fn wgc_serves_a_window_without_touching_the_floor() {
    let mut os = ScriptedOs::new(true);
    os.wgc_window = Ok(solid(FRAME, BLUE));
    let (reply, calls) = shoot(os, &window_target());
    let frame = reply.expect("a WGC frame");
    assert_eq!(frame.route, Some(CaptureRoute::Wgc));
    assert_eq!((frame.width, frame.height), (40, 30));
    assert_eq!(calls, ["wgc_window"]);
}

#[test]
fn the_floor_runs_once_when_wgc_has_no_picture() {
    for (wgc, answer, expected) in [
        (
            false,
            Err(CaptureFault::ItemUnavailable),
            vec!["print_window"],
        ),
        (
            true,
            Err(CaptureFault::ItemUnavailable),
            vec!["wgc_window", "print_window"],
        ),
        (
            true,
            Err(CaptureFault::NullFrame),
            vec!["wgc_window", "print_window"],
        ),
        (
            true,
            Ok(solid(FRAME, CLEAR)),
            vec!["wgc_window", "print_window"],
        ),
    ] {
        let mut os = ScriptedOs::new(wgc);
        os.wgc_window = answer;
        let (reply, calls) = shoot(os, &window_target());
        let frame = reply.expect("a floor frame");
        assert_eq!(frame.route, Some(CaptureRoute::PrintWindow));
        // The visible frame, one pixel in on every side.
        assert_eq!((frame.width, frame.height), (38, 28));
        assert_eq!(calls, expected);
    }
}

#[test]
fn a_near_black_print_window_frame_is_refused_and_a_dark_window_is_not() {
    let mut os = ScriptedOs::new(false);
    os.print_window = Ok(solid(WINDOW, DARK));
    let (reply, _) = shoot(os, &window_target());
    assert_eq!(
        refused(reply),
        (EngineCode::CaptureFailed, Some(Reason::BlackFrame))
    );

    // A fifth of the rows lit: a dark interface, not a failed print.
    let mut os = ScriptedOs::new(false);
    os.print_window = Ok(bright_rows(solid(WINDOW, DARK), 6));
    let (reply, _) = shoot(os, &window_target());
    assert_eq!(
        reply.expect("a dark window").route,
        Some(CaptureRoute::PrintWindow)
    );
}

#[test]
fn a_hung_window_never_reaches_print_window() {
    let mut os = ScriptedOs::new(true);
    os.facts.hung = true;
    let (reply, calls) = shoot(os, &window_target());
    assert_eq!(
        refused(reply),
        (EngineCode::CaptureFailed, Some(Reason::Timeout))
    );
    assert_eq!(calls, ["wgc_window"]);
}

#[test]
fn an_elevated_window_is_wgc_or_nothing() {
    for (wgc, answer, expected) in [
        (false, Err(CaptureFault::ItemUnavailable), vec![]),
        (true, Err(CaptureFault::ItemUnavailable), vec!["wgc_window"]),
        (
            true,
            Ok(solid(FRAME, CLEAR)),
            vec!["wgc_window", "wgc_window"],
        ),
    ] {
        let mut os = ScriptedOs::new(wgc);
        os.facts.elevated = true;
        os.wgc_window = answer;
        let (reply, calls) = shoot(os, &window_target());
        assert_eq!(
            refused(reply),
            (EngineCode::CaptureUnavailable, Some(Reason::ElevatedTarget))
        );
        assert_eq!(calls, expected);
    }

    let mut os = ScriptedOs::new(true);
    os.facts.elevated = true;
    os.wgc_window = Ok(solid(FRAME, GRAY));
    let (reply, _) = shoot(os, &window_target());
    assert_eq!(reply.expect("WGC serves it").route, Some(CaptureRoute::Wgc));
}

#[test]
fn a_window_that_cannot_be_shown_is_refused_before_any_capture_call() {
    let mut minimized = ScriptedOs::new(true);
    minimized.facts.iconic = true;
    let mut elsewhere = ScriptedOs::new(true);
    elsewhere.facts.cloaked = true;
    let gone = omo_computer_core::backend::Target::Window("7".to_owned());
    let malformed = omo_computer_core::backend::Target::Window("0x20A3C".to_owned());
    for (os, target, code, reason) in [
        (
            minimized,
            window_target(),
            EngineCode::CaptureUnavailable,
            Some(Reason::Minimized),
        ),
        (
            elsewhere,
            window_target(),
            EngineCode::CaptureUnavailable,
            Some(Reason::OtherDesktop),
        ),
        (
            ScriptedOs::new(true),
            gone,
            EngineCode::WindowNotFound,
            None,
        ),
        (
            ScriptedOs::new(true),
            malformed,
            EngineCode::WindowNotFound,
            None,
        ),
    ] {
        let (reply, calls) = shoot(os, &target);
        assert_eq!(refused(reply), (code, reason));
        assert!(calls.is_empty(), "{calls:?}");
    }
}
