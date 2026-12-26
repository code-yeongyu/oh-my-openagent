//! Display frames: the WGC and `BitBlt` routes, and agreement with the plan the session maps
//! frame points through.

use omo_computer_core::backend::Target;
use omo_computer_core::capabilities::CaptureRoute;
use omo_computer_core::error::EngineCode;
use omo_computer_core::frame::{composite, DisplaySelector, FrameGeometry};

use super::kit::{monitor, pixel, rect, refused, shoot, ScriptedOs, BLUE, OPTIONS};
use crate::capture::types::CaptureFault;
use crate::capture::Capturer;

#[test]
fn a_display_without_a_wgc_picture_is_read_through_bitblt() {
    for (wgc, fault, route, expected) in [
        (true, None, CaptureRoute::Wgc, vec!["wgc_monitor"]),
        (false, None, CaptureRoute::Composite, vec!["bitblt_monitor"]),
        (
            true,
            Some(CaptureFault::ItemUnavailable),
            CaptureRoute::Composite,
            vec!["wgc_monitor", "bitblt_monitor"],
        ),
        (
            true,
            Some(CaptureFault::NullFrame),
            CaptureRoute::Composite,
            vec!["wgc_monitor", "bitblt_monitor"],
        ),
    ] {
        let mut os = ScriptedOs::new(wgc);
        os.wgc_monitor = fault;
        let (reply, calls) = shoot(os, &Target::Display(r"\\.\DISPLAY1".to_owned()));
        let frame = reply.expect("a display frame");
        assert_eq!(frame.route, Some(route));
        assert_eq!((frame.width, frame.height), (192, 108));
        assert_eq!(calls, expected);
    }
    let (reply, _) = shoot(ScriptedOs::new(true), &Target::Display("nope".to_owned()));
    assert_eq!(refused(reply), (EngineCode::InvalidTarget, None));
}

/// The desktop point the session reads from pixel `(x, y)` of a desktop frame.
fn mapped(capturer: &mut Capturer<ScriptedOs>, x: f64, y: f64) -> (f64, f64) {
    let displays = capturer.displays().expect("displays");
    let frame = capturer.capture(&Target::Desktop, &OPTIONS).expect("frame");
    let plan = composite(&displays, &DisplaySelector::All, None).expect("plan");
    FrameGeometry::desktop(plan.regions, plan.width, plan.height, 1)
        .resized_to(frame.width, frame.height)
        .map_point(x, y, None)
        .expect("a point on a display")
}

#[test]
fn a_mixed_scale_desktop_maps_every_pixel_to_its_physical_point() {
    let mut os = ScriptedOs::new(true);
    os.monitors = vec![
        monitor(1, rect(0, 0, 192, 108), 96),
        monitor(2, rect(192, -20, 256, 144), 144),
    ];
    let mut capturer = Capturer::new(os);
    let frame = capturer.capture(&Target::Desktop, &OPTIONS).expect("frame");
    assert_eq!((frame.width, frame.height), (448, 144));
    // Pixel (200, 0) is the second display's (8, 0), at the virtual-screen point (200, -20).
    assert_eq!(pixel(&frame, 200, 0), [0xE0, 0xE0, 0xE0]);
    let (x, y) = mapped(&mut capturer, 200.0, 0.0);
    assert!(
        (x - 200.0).abs() < 1e-6 && (y + 20.0).abs() < 1e-6,
        "{x},{y}"
    );
}

#[test]
fn a_display_the_session_plan_drops_is_left_out_of_the_frame() {
    // Side by side the two hold few enough physical pixels, but the plan is drawn at the second
    // display's 500 % and drops it.
    let mut os = ScriptedOs::new(true);
    os.monitors = vec![
        monitor(1, rect(0, 0, 4000, 1000), 96),
        monitor(2, rect(4000, 0, 8000, 1000), 480),
    ];
    let mut capturer = Capturer::new(os);
    let frame = capturer.capture(&Target::Desktop, &OPTIONS).expect("frame");
    assert_eq!((frame.width, frame.height), (4000, 1000));
    assert_eq!(pixel(&frame, 0, 0), [BLUE[2], BLUE[1], BLUE[0]]);
    let (x, _) = mapped(&mut capturer, 3000.0, 0.0);
    assert!((x - 3000.0).abs() < 1e-6, "{x}");
}
