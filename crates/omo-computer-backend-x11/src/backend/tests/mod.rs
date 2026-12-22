//! The assembled backend over an in-memory display.

mod parts;

use omo_computer_core::backend::InputEvent;
use omo_computer_core::observation::CursorMode;
use omo_computer_core::params::Button;

use super::*;
use crate::capture::fake::{FakeX, GREEN};
use crate::capture::server::PixelRect;
use crate::capture::server::XError;
use crate::input::fake::{FakeInput, OWNER, TARGET};
use crate::input::BackgroundPointer;
use crate::mark::MarkServer;
use crate::raw::fake::{FakeRaw, ALT, CTRL, ESCAPE, KEYBOARD, LETTER, SHIFT};
use crate::raw::watch::UserWatch;
use crate::raw::RawServer;
use omo_computer_backend_atspi::process::ClientProcess;
use std::cell::RefCell;

fn options() -> CaptureOptions {
    CaptureOptions {
        cursor: true,
        crosshair: None,
        region: None,
    }
}

#[test]
fn no_display_refuses_capture_and_displays_with_nothing_sent() {
    let mut backend = X11Backend::from_env(None, None, None);
    assert_eq!(backend.display_server(), "none");
    let ruled = Refusal::new(EngineCode::Internal, Reason::NoDisplayServer);
    assert_eq!(
        backend.capture(&Target::Desktop, &options()).unwrap_err(),
        ruled
    );
    assert_eq!(backend.displays().unwrap_err(), ruled);
    assert_eq!(
        backend.windows(&WindowFilter::default()).unwrap_err(),
        ruled
    );
    let input = TaggedInput {
        event: omo_computer_core::backend::InputEvent::Text("x".into()),
        tag: 1,
    };
    assert_eq!(
        backend
            .post_input(&input, Route::ForegroundHid)
            .unwrap_err(),
        ruled
    );
    let mut empty = X11Backend::from_env(Some(""), None, None);
    assert_eq!(empty.display_server(), "none");
    assert_eq!(
        empty.capture(&Target::Desktop, &options()).unwrap_err(),
        ruled
    );
}

#[test]
fn capabilities_report_the_display_server_state() {
    let none = X11Backend::from_env(None, None, None).capabilities();
    assert_eq!(none.backend, "x11");
    assert!(!none.capture.available);
    assert_eq!(none.capture.reason.as_deref(), Some("no_display_server"));
    let mut server = FakeX::two_screens();
    server.composite_extension = false;
    let live =
        X11Backend::with(Some(X11Capture::new(server, None)), Parts::default()).capabilities();
    assert!(live.capture.available && live.window_capture.available);
    assert_eq!(live.capture.route, Some(CaptureRoute::RootCrop));
    assert_eq!(live.display_count, 2);
}

#[test]
fn capture_returns_png_with_its_annotations() {
    let server = FakeX::single(160, 120).with_window(
        9,
        PixelRect {
            x: 10,
            y: 10,
            width: 50,
            height: 40,
        },
        GREEN,
    );
    let mut backend = X11Backend::with(Some(X11Capture::new(server, None)), Parts::default());
    let frame = backend
        .capture(&Target::Window("9".into()), &options())
        .expect("frame");
    assert_eq!((frame.width, frame.height), (50, 40));
    assert_eq!(frame.mime, ImageMime::Png);
    assert!(frame.bytes.starts_with(b"\x89PNG"));
    assert_eq!(frame.route, Some(CaptureRoute::Composite));
    assert_eq!(frame.occluders_visible, Some(false));
    assert_eq!(frame.cursor, Some(CursorMode::None));
}
