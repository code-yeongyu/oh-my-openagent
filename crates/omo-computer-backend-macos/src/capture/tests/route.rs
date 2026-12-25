//! The capture route ladder: SkyLight first when its symbols resolved, the helper behind it, and
//! SkyLight alone for a window on another Space.

use omo_computer_core::backend::{CaptureOptions, Refusal, Target};
use omo_computer_core::capabilities::CaptureRoute;
use omo_computer_core::error::{EngineCode, Reason};
use omo_computer_core::listing::Placement;
use omo_computer_core::observation::CursorMode;

use super::kit::{window, FakeOs, FakeSkylight, OWN_PID};
use crate::capture::helper::{HelperRequest, ShotTarget};
use crate::capture::pixels::decode_png;
use crate::capture::placement::ManagedDisplay;
use crate::capture::types::{AxWindowFacts, CaptureFault};
use crate::capture::{CaptureRouteTaken, Capturer};

const POINTER: CaptureOptions = CaptureOptions {
    cursor: true,
    crosshair: None,
    region: None,
};

const NO_POINTER: CaptureOptions = CaptureOptions {
    cursor: false,
    crosshair: None,
    region: None,
};

fn target() -> Target {
    Target::Window("7".into())
}

const OTHER_DESKTOP: Refusal = Refusal::new(EngineCode::CaptureUnavailable, Reason::OtherDesktop);

const FAULTS: [CaptureFault; 5] = [
    CaptureFault::NullFrame,
    CaptureFault::Timeout,
    CaptureFault::HelperGone,
    CaptureFault::Denied,
    CaptureFault::Protocol,
];

/// Window 7 on the Space its display shows, on another one, or with no Space read at all.
fn placed(placement: Placement, skylight: Option<FakeSkylight>) -> Capturer<FakeOs> {
    let mut os = FakeOs::with_windows(vec![window(7, 70)]);
    os.skylight = skylight;
    let space = match placement {
        Placement::Current => Some(1),
        Placement::Other => Some(2),
        Placement::Unknown => None,
    };
    if let Some(space) = space {
        os.spaces.insert(7, vec![space]);
        os.managed = Some(vec![ManagedDisplay {
            current: Some(1),
            spaces: vec![1, 2],
        }]);
    }
    Capturer::new(os, OWN_PID)
}

/// How many captures each route was asked for: SkyLight, then the helper.
fn asked(capturer: &Capturer<FakeOs>) -> (u32, usize) {
    let os = capturer.os();
    let skylight = os.skylight.as_ref().map_or(0, |route| route.calls);
    (skylight, os.helper.requests.len())
}

#[test]
fn route_decision_table() {
    use Placement::{Current, Other, Unknown};
    let skylight = Ok((Some(CaptureRoute::SkyLight), Some(CursorMode::None)));
    let public = Ok((Some(CaptureRoute::SckWindow), Some(CursorMode::None)));
    let pointer = Ok((Some(CaptureRoute::SckWindow), Some(CursorMode::Os)));
    let refused = Err(OTHER_DESKTOP);
    // placement, SkyLight resolved, pointer asked -> reply, (SkyLight, helper) captures
    let table = [
        (Current, true, false, &skylight, (1, 0)),
        (Current, true, true, &pointer, (0, 1)),
        (Current, false, false, &public, (0, 1)),
        (Current, false, true, &pointer, (0, 1)),
        (Unknown, true, false, &skylight, (1, 0)),
        (Unknown, true, true, &pointer, (0, 1)),
        (Unknown, false, false, &public, (0, 1)),
        (Unknown, false, true, &pointer, (0, 1)),
        (Other, true, false, &skylight, (1, 0)),
        // The pointer is on the Space being shown, so it is never over this window.
        (Other, true, true, &skylight, (1, 0)),
        (Other, false, false, &refused, (0, 0)),
        (Other, false, true, &refused, (0, 0)),
    ];
    for (placement, resolved, cursor, expected, captures) in table {
        let case = format!("{placement:?} skylight={resolved} cursor={cursor}");
        let mut capturer = placed(placement, resolved.then_some(FakeSkylight::OPAQUE));
        let options = if cursor { POINTER } else { NO_POINTER };
        let reply = capturer
            .capture(&target(), &options)
            .map(|frame| (frame.route, frame.cursor));
        assert_eq!(&reply, expected, "{case}");
        assert_eq!(asked(&capturer), captures, "{case}");
    }
}

#[test]
fn a_failed_skylight_capture_of_another_space_never_takes_the_public_route() {
    let transparent = FakeSkylight::TRANSPARENT.answer;
    for answer in FAULTS.map(Err).into_iter().chain([transparent]) {
        let mut capturer = placed(Placement::Other, Some(FakeSkylight::answering(answer)));
        assert_eq!(
            capturer.capture(&target(), &NO_POINTER),
            Err(OTHER_DESKTOP),
            "{answer:?}"
        );
        assert_eq!(asked(&capturer), (1, 0), "{answer:?}");
        assert_eq!(capturer.last_route(), None, "{answer:?}");
    }
}

#[test]
fn a_skylight_fault_on_the_current_space_falls_back_to_the_helper() {
    for fault in FAULTS {
        let skylight = FakeSkylight::answering(Err(fault));
        let mut capturer = placed(Placement::Current, Some(skylight));
        let frame = capturer.capture(&target(), &NO_POINTER).expect("frame");
        assert_eq!(frame.route, Some(CaptureRoute::SckWindow), "{fault:?}");
        assert_eq!(asked(&capturer), (1, 1), "{fault:?}");
    }
}

#[test]
fn a_translucent_skylight_pixel_keeps_its_colour() {
    // Half-transparent (200, 100, 0) as SkyLight's bitmap stores it: colour times alpha.
    let skylight = FakeSkylight::answering(Ok([100, 50, 0, 128]));
    let mut capturer = placed(Placement::Current, Some(skylight));
    let frame = capturer.capture(&target(), &NO_POINTER).expect("frame");
    let image = decode_png(&frame.bytes).expect("png");
    assert_eq!(image.get_pixel(0, 0).0, [199, 100, 0, 128]);
}

#[test]
fn skylight_symbol_missing_falls_back_to_sck() {
    let os = FakeOs::with_windows(vec![window(7, 70)]);
    let mut capturer = Capturer::new(os, OWN_PID);
    let frame = capturer.capture(&target(), &POINTER).expect("frame");
    assert!(frame.width > 0);
    assert_eq!(capturer.last_route(), Some(CaptureRouteTaken::Helper));
    assert!(
        matches!(
            capturer.os().helper.requests.as_slice(),
            [HelperRequest::Screenshot {
                target: ShotTarget::Window { window: 7 },
                cursor: true,
                ..
            }]
        ),
        "the default frame carries the pointer: {:?}",
        capturer.os().helper.requests
    );
    assert_eq!(frame.route, Some(CaptureRoute::SckWindow));
}

#[test]
fn skylight_transparent_frame_falls_back_to_the_helper() {
    let mut os = FakeOs::with_windows(vec![window(7, 70)]);
    os.skylight = Some(FakeSkylight::TRANSPARENT);
    let mut capturer = Capturer::new(os, OWN_PID);
    capturer.capture(&target(), &NO_POINTER).expect("frame");
    assert_eq!(capturer.os().skylight.as_ref().map(|s| s.calls), Some(1));
    assert_eq!(capturer.last_route(), Some(CaptureRouteTaken::Helper));
}

#[test]
fn cursor_contract_reports_none_without_pointer_and_os_with_pointer() {
    let mut capturer = Capturer::new(FakeOs::with_windows(vec![window(7, 70)]), OWN_PID);
    let background = capturer
        .capture(&target(), &NO_POINTER)
        .expect("background");
    assert_eq!(background.cursor, Some(CursorMode::None));
    let lease = capturer.capture(&target(), &POINTER).expect("lease");
    assert_eq!(lease.cursor, Some(CursorMode::Os));
    assert!(matches!(
        capturer.os().helper.requests.as_slice(),
        [
            HelperRequest::Screenshot { cursor: false, .. },
            HelperRequest::Screenshot { cursor: true, .. }
        ]
    ));
}

#[test]
fn skylight_never_takes_a_pointer_frame() {
    let mut os = FakeOs::with_windows(vec![window(7, 70)]);
    os.skylight = Some(FakeSkylight::OPAQUE);
    let mut capturer = Capturer::new(os, OWN_PID);
    capturer.capture(&target(), &POINTER).expect("frame");
    assert_eq!(
        capturer.os().skylight.as_ref().map(|s| s.calls),
        Some(0),
        "the SkyLight capture draws no pointer"
    );
    assert_eq!(capturer.last_route(), Some(CaptureRouteTaken::Helper));
    assert!(matches!(
        capturer.os().helper.requests.as_slice(),
        [HelperRequest::Screenshot { cursor: true, .. }]
    ));
}

#[test]
fn minimized_window_is_capture_unavailable() {
    let mut os = FakeOs::with_windows(vec![window(7, 70)]);
    os.ax.insert(
        7,
        AxWindowFacts {
            minimized: true,
            ..AxWindowFacts::default()
        },
    );
    let mut capturer = Capturer::new(os, OWN_PID);
    assert_eq!(
        capturer.capture(&target(), &POINTER),
        Err(Refusal::new(
            EngineCode::CaptureUnavailable,
            Reason::Minimized
        ))
    );
    assert!(
        capturer.os().helper.requests.is_empty(),
        "nothing is captured, nothing restored"
    );
    assert_eq!(capturer.last_route(), None);
}

#[test]
fn unknown_window_is_window_not_found() {
    let mut capturer = Capturer::new(FakeOs::with_windows(vec![window(7, 70)]), OWN_PID);
    for id in ["8", "not-a-number"] {
        assert_eq!(
            capturer.capture(&Target::Window(id.into()), &POINTER),
            Err(Refusal::bare(EngineCode::WindowNotFound))
        );
    }
    assert!(capturer.os().helper.requests.is_empty());
}
