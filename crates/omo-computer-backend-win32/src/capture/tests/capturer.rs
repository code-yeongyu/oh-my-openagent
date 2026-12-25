//! The entry point: Session 0, the advertised capabilities, the region and the crosshair.

use omo_computer_core::backend::{CaptureOptions, Target};
use omo_computer_core::capabilities::CaptureRoute;
use omo_computer_core::error::{EngineCode, Reason};
use omo_computer_core::listing::Rect;
use omo_computer_core::observation::CursorMode;
use omo_computer_core::params::Point;

use super::kit::{pixel, refused, solid, window_target, ScriptedOs, BLUE, FRAME, OPTIONS};
use crate::capture::Capturer;

#[test]
fn session_0_is_refused_before_any_windows_call() {
    let mut os = ScriptedOs::new(true);
    os.session_id = 0;
    let mut capturer = Capturer::new(os);
    let refusal = (EngineCode::PermissionDenied, Some(Reason::NotInteractive));
    for target in [window_target(), Target::Desktop] {
        assert_eq!(refused(capturer.capture(&target, &OPTIONS)), refusal);
    }
    assert_eq!(
        capturer.displays().expect_err("no displays").code,
        refusal.0
    );
    let capabilities = capturer.capabilities();
    assert!(!capabilities.capture.available && !capabilities.window_capture.available);
    assert_eq!(
        capabilities.capture.reason.as_deref(),
        Some("not_interactive")
    );
    assert_eq!(capabilities.capture.route, None);
    assert!(capturer.os().calls.is_empty(), "{:?}", capturer.os().calls);
}

#[test]
fn an_interactive_session_advertises_capture_and_no_text_recognition() {
    for (wgc, route) in [
        (true, CaptureRoute::Wgc),
        (false, CaptureRoute::PrintWindow),
    ] {
        let capabilities = Capturer::new(ScriptedOs::new(wgc)).capabilities();
        assert!(capabilities.capture.available && capabilities.window_capture.available);
        assert_eq!(capabilities.capture.route, Some(route));
        assert!(!capabilities.ocr, "no caller reads recognised text");
    }
}

#[test]
fn displays_report_physical_bounds_with_the_scale_beside_them() {
    let displays = Capturer::new(ScriptedOs::new(true))
        .displays()
        .expect("displays");
    assert_eq!(displays[0].id, r"\\.\DISPLAY1");
    assert!((displays[0].scale - 1.5).abs() < f64::EPSILON);
    assert!((displays[0].bounds.width - 192.0).abs() < f64::EPSILON);
}

fn shot(
    options: &CaptureOptions,
) -> omo_computer_core::backend::BackendResult<omo_computer_core::backend::FrameBytes> {
    let mut os = ScriptedOs::new(true);
    let mut frame = solid(FRAME, BLUE);
    // One red pixel at (5, 3).
    let at = (3 * 40 + 5) * 4;
    frame.bgra[at..at + 4].copy_from_slice(&[0, 0, 0xFF, 0xFF]);
    os.wgc_window = Ok(frame);
    Capturer::new(os).capture(&window_target(), options)
}

#[test]
fn a_region_and_a_crosshair_are_read_in_frame_pixels() {
    let region = |x, y, width, height| CaptureOptions {
        region: Some(Rect {
            x,
            y,
            width,
            height,
        }),
        ..OPTIONS
    };
    let cropped = shot(&region(5.0, 3.0, 4.0, 2.0)).expect("a region");
    assert_eq!((cropped.width, cropped.height), (4, 2));
    assert_eq!(pixel(&cropped, 0, 0), [0xFF, 0, 0]);
    for outside in [region(40.0, 0.0, 4.0, 4.0), region(1e12, 1e12, 1e12, 1e12)] {
        assert_eq!(refused(shot(&outside)), (EngineCode::InvalidTarget, None));
    }

    let marked = shot(&CaptureOptions {
        cursor: true,
        crosshair: Some(Point { x: 20.0, y: 10.0 }),
        region: None,
    })
    .expect("a crosshair");
    assert_eq!(pixel(&marked, 20, 10), [0xFF; 3]);
    assert_eq!(pixel(&marked, 30, 10), [BLUE[2], BLUE[1], BLUE[0]]);
    assert_eq!(marked.cursor, Some(CursorMode::Os));
    assert_eq!(
        shot(&OPTIONS).expect("a frame").cursor,
        Some(CursorMode::None)
    );
}
