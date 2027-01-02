//! What the backend says of itself and of the desktop.

use std::sync::atomic::Ordering;

use omo_computer_core::ax::AxReader;
use omo_computer_core::backend::input_guard::{GuardPolicy, InputGuard};
use omo_computer_core::backend::{Backend, Route, WindowFilter};
use omo_computer_core::capabilities::{BackgroundReach, DeliveryMode, InputMode};
use omo_computer_core::intervention::TargetState;
use omo_computer_core::listing::Placement;
use omo_computer_core::results::{HostFault, PermissionState};

use super::kit::{assemble, assembled, pieces, PID, WINDOW};
use crate::apps::tests::kit as apps;

const SNAPSHOT: &str = include_str!("capabilities.json");

#[test]
fn the_capabilities_of_a_mac_with_every_grant_are_the_recorded_ones() {
    let (backend, _guard, _mac) = assembled(Placement::Current);
    let expected: serde_json::Value = serde_json::from_str(SNAPSHOT).expect("snapshot");
    let read = serde_json::to_value(backend.capabilities()).expect("capabilities");
    assert_eq!(
        read,
        expected,
        "{}",
        serde_json::to_string_pretty(&read).expect("json")
    );
}

#[test]
fn a_missing_grant_or_part_takes_away_what_needs_it_and_says_why() {
    let (backend, _guard, mac) = assembled(Placement::Current);
    mac.has_helper.store(false, Ordering::SeqCst);
    let no_helper = backend.capabilities();
    let reason = no_helper.capture.reason.as_deref();
    assert_eq!(reason, Some("capture_helper_missing"));
    assert!(no_helper.window_capture.available, "SkyLight needs none");
    for state in [PermissionState::Denied, PermissionState::Unknown] {
        {
            let mut probe = mac.probe.lock().expect("probe");
            (probe.capture, probe.input) = (state, state);
            probe.accessibility = state;
        }
        let none = backend.capabilities();
        assert!(!none.capture.available && !none.window_capture.available);
        assert!(!none.window_input.available && !none.background_window_input);
        assert!(!none.observe && !none.settle);
        assert_eq!((none.delivery_modes, none.input_modes), (vec![], vec![]));
    }

    let mac = super::kit::mac();
    let mut parts = pieces(&mac, Placement::Current);
    parts.keys = None;
    parts.desk = None;
    let (mut backend, _guard) = assemble(&mac, parts);
    let caps = backend.capabilities();
    assert_eq!(caps.background_reach, BackgroundReach::PointerOnly);
    assert_eq!(caps.delivery_modes, [DeliveryMode::Background]);
    assert_eq!(
        caps.input_modes,
        [InputMode::Pointer, InputMode::Keyboard, InputMode::Ax],
        "a lease's own keys and accessibility are still there"
    );
    assert!(
        backend.foreground().is_none(),
        "no lease without its symbols"
    );
}

#[test]
fn a_diagnosis_names_each_missing_grant_with_its_pane_and_each_missing_helper() {
    let (backend, _guard, mac) = assembled(Placement::Current);
    let healthy = backend.diagnose().expect("a diagnosis");
    assert_eq!(healthy.host_faults, []);
    assert_eq!(
        healthy.permissions["accessibility"].state,
        PermissionState::Granted
    );
    mac.has_helper.store(false, Ordering::SeqCst);
    mac.has_presence_helper.store(false, Ordering::SeqCst);
    mac.probe.lock().expect("probe").input = PermissionState::Denied;
    let lacking = backend.diagnose().expect("a diagnosis");
    assert_eq!(
        lacking.host_faults,
        [
            HostFault::CaptureHelperMissing,
            HostFault::PresenceHelperMissing
        ]
    );
    let input = &lacking.permissions["input"];
    assert_eq!(input.state, PermissionState::Denied);
    let pane = input.settings_url.as_deref().expect("a pane");
    assert!(pane.ends_with("?Privacy_Accessibility"), "{pane}");
}

#[test]
fn a_session_that_names_no_window_is_diagnosed_only_with_the_grant_to_ask() {
    let mac = super::kit::mac();
    let mut parts = pieces(&mac, Placement::Current);
    let mut desk = apps::Mac::idle();
    desk.listed.clear();
    desk.lists(apps::USER, "AXApplication", None);
    parts.ax.launching = Some(Box::new(desk));
    let (backend, _guard) = assemble(&mac, parts);
    let faults = || backend.diagnose().expect("a diagnosis").host_faults;
    assert_eq!(faults(), [HostFault::AxAnswersApplication]);
    mac.probe.lock().expect("probe").accessibility = PermissionState::Denied;
    assert_eq!(faults(), []);
}

/// Failure case of the item: either of the two on its default implementation fails here.
#[test]
fn the_backend_answers_intervention_and_types_text_itself() {
    let (mut backend, _guard, _mac) = assembled(Placement::Current);
    assert!(backend.intervention().is_some());
    let mut asked = 0;
    let typed = backend.post_text("abc", Route::ForegroundHid, 7, &mut |_| {
        asked += 1;
        asked == 2
    });
    assert_eq!((typed.sent, typed.of, typed.interrupted), (2, 3, true));
}

#[test]
fn the_users_last_input_is_the_front_applications_and_never_the_engines_own() {
    let (mut backend, mut guard, mac) = assembled(Placement::Current);
    mac.front.store(u64::from(PID), Ordering::SeqCst);
    mac.idle.store(400, Ordering::SeqCst);
    let read = |backend: &super::kit::Backend| {
        let source = backend.intervention().expect("reads");
        assert_eq!(source.last_user_input_ms(1), None, "not in front");
        source.last_user_input_ms(PID)
    };
    assert_eq!(read(&backend), Some(99_600));
    guard.arm(GuardPolicy::default()).expect("armed");
    assert_eq!(
        read(&backend),
        None,
        "the guard judges the input of a lease"
    );
    assert_eq!(guard.disarm(), None);
    mac.idle.store(0, Ordering::SeqCst);
    backend.post_text("a", Route::ForegroundHid, 7, &mut |_| false);
    assert_eq!(read(&backend), None, "that was the engine");
    mac.now.fetch_add(5_000, Ordering::SeqCst);
    assert_eq!(read(&backend), Some(105_000));
}

#[test]
fn a_listed_window_whose_process_is_gone_or_replaced_has_exited() {
    let (mut backend, _guard, mac) = assembled(Placement::Current);
    let id = WINDOW.to_string();
    let state = |backend: &super::kit::Backend| {
        let source = backend.intervention().expect("reads");
        source.target_liveness(&id).map(|target| target.state)
    };
    mac.starts.lock().expect("starts").clear();
    assert_eq!(state(&backend), None, "never listed");
    let list = backend.windows(&WindowFilter::default()).expect("windows");
    assert_eq!(list.windows[0].placement, Placement::Current);
    assert_eq!(state(&backend), Some(TargetState::Exited));
    let start = list.windows[0].identity.process_start;
    mac.starts.lock().expect("starts").insert(PID, start);
    assert_eq!(state(&backend), None);
    mac.starts.lock().expect("starts").insert(PID, start + 1);
    assert_eq!(state(&backend), Some(TargetState::Exited), "a reused pid");
}

#[test]
fn the_reader_and_the_settle_source_share_one_client() {
    let (mut backend, _guard, mac) = assembled(Placement::Current);
    let id = WINDOW.to_string();
    let reader: &mut dyn AxReader = backend.ax_reader().expect("reader");
    reader.root(&id).expect("root");
    let before = reader.now_ms();
    let mut settle = backend.settle_source().expect("settle");
    assert_eq!(settle.busy(&id), Ok(None));
    // The deadline is on the backend's clock, which is far ahead of the server's.
    let until = mac.now.load(Ordering::SeqCst) + 30;
    assert_eq!(settle.wait_event(until), Ok(None));
    let waited = backend.ax_reader().expect("reader").now_ms() - before;
    assert_eq!(waited, 30);
}
