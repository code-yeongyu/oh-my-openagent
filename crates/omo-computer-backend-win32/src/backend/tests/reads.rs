//! What the assembly reports: capabilities, windows, liveness, the session and the settle clock.

use omo_computer_core::backend::{
    Backend, BackendClock, CaptureOptions, Colour, Target, WindowFilter,
};
use omo_computer_core::capabilities::{DeliveryMode, InputMode};
use omo_computer_core::intervention::{TargetLiveness, TargetState};
use omo_computer_core::report::Platform;
use omo_computer_core::results::PermissionState;
use omo_computer_core::session_state::Tristate;

use super::kit::{assembled, EDITOR, EDITOR_PID, UNKNOWN};
use crate::backend::WIN32_BACKEND;

#[test]
fn an_interactive_session_offers_capture_reading_and_the_foreground_only() {
    let (backend, _guard, _script) = assembled(2);
    let caps = backend.capabilities();
    assert_eq!(
        (caps.backend.as_str(), caps.display_count),
        (WIN32_BACKEND, 1)
    );
    assert!(caps.capture.available && caps.window_capture.available);
    assert!(caps.window_input.available && caps.observe && caps.settle);
    assert_eq!(caps.delivery_modes, [DeliveryMode::Foreground]);
    assert_eq!(caps.input_modes, [InputMode::Pointer, InputMode::Keyboard]);
    assert!(!caps.background_window_input && !caps.ocr);
    let probe = backend.probe_permissions();
    assert_eq!(probe.input, PermissionState::Granted);
    assert_eq!(probe.capture, PermissionState::Granted);
    assert_eq!(probe.accessibility, PermissionState::Granted);
    assert_eq!(backend.platform(), Some(Platform::Windows));
}

#[test]
fn a_service_session_offers_nothing_and_says_why() {
    let (backend, _guard, _script) = assembled(0);
    let caps = backend.capabilities();
    assert!(!caps.capture.available && !caps.window_input.available);
    assert_eq!(caps.window_input.reason.as_deref(), Some("not_interactive"));
    assert!(!caps.observe && !caps.settle);
    assert_eq!((caps.delivery_modes.len(), caps.input_modes.len()), (0, 0));
    assert_eq!(backend.probe_permissions().input, PermissionState::Denied);
}

#[test]
fn windows_displays_and_frames_come_from_their_own_halves() {
    let (mut backend, _guard, _script) = assembled(2);
    let listing = backend.windows(&WindowFilter::default()).expect("windows");
    assert_eq!(listing.windows[0].id, EDITOR.id());
    assert_eq!(backend.displays().expect("displays").len(), 1);
    let options = CaptureOptions {
        cursor: false,
        crosshair: None,
        region: None,
    };
    let frame = backend.capture(&Target::Desktop, &options).expect("frame");
    assert_eq!((frame.width, frame.height), (4, 2));
    assert!(backend.ax_reader().is_some());
    let path = backend.executable_path(EDITOR_PID);
    assert_eq!(path.as_deref(), Some(r"C:\Windows\notepad.exe"));
}

fn liveness(state: TargetState) -> Option<TargetLiveness> {
    Some(TargetLiveness {
        state,
        pid: EDITOR_PID,
        exit_code: None,
        signal: None,
    })
}

#[test]
fn a_target_is_hung_or_its_process_is_gone_and_a_closed_window_is_neither() {
    let (mut backend, _guard, script) = assembled(2);
    let read = |backend: &dyn Backend| {
        let reads = backend.intervention().expect("intervention reads");
        reads.target_liveness(&EDITOR.id())
    };
    script.lock().running = false;
    assert_eq!(
        read(&backend),
        None,
        "a window nobody listed has no known process"
    );
    script.lock().running = true;
    backend.windows(&WindowFilter::default()).expect("windows");
    assert_eq!(read(&backend), None);
    script.lock().hung.insert(EDITOR.0);
    assert_eq!(read(&backend), liveness(TargetState::Unresponsive));
    script.lock().hung.clear();
    script.lock().windows.clear();
    backend.windows(&WindowFilter::default()).expect("windows");
    assert_eq!(read(&backend), None, "its process still runs");
    script.lock().running = false;
    assert_eq!(read(&backend), liveness(TargetState::Exited));
}

#[test]
fn the_front_process_and_the_live_session_are_read_every_time() {
    let (backend, _guard, script) = assembled(2);
    let reads = backend.intervention().expect("intervention reads");
    assert_eq!(reads.frontmost_pid(), Some(EDITOR_PID));
    let active = |expected| {
        let state = reads.session_state().expect("a state");
        assert_eq!(state.session_active, expected);
        assert_eq!(state.screen_locked, UNKNOWN, "never guessed");
        assert_eq!(state.sampled_at, script.now_ms());
    };
    active(Tristate::Known(true));
    script.lock().session_active = Tristate::Known(false);
    active(Tristate::Known(false));
    script.lock().front = None;
    assert_eq!(reads.frontmost_pid(), None);
}

/// The settle asks for a time on the backend's clock; the server counts from its own start.
#[test]
fn a_settle_wait_ends_on_the_backends_clock() {
    let (mut backend, _guard, script) = assembled(2);
    let start = backend.clock().expect("a clock").now_ms();
    let mut source = backend.settle_source().expect("a settle source");
    assert_eq!(source.wait_event(start + 300), Ok(None));
    assert_eq!(script.now_ms(), start + 300);
}

#[test]
fn the_presence_surface_takes_the_sessions_colour() {
    let (mut backend, _guard, script) = assembled(2);
    let colour = Colour::parse("#7f22fe").expect("a colour");
    let mut surface = backend.presence().expect("a surface");
    surface.set_colour(colour);
    assert_eq!(script.take_log(), [format!("colour {colour:?}")]);
}
