//! The user's stop chord, heard by a real session over the assembled backend, with no host relay.

use std::sync::atomic::Ordering;

use omo_computer_core::capabilities::DeafReason;
use omo_computer_core::listing::Placement;
use omo_computer_core::paths::Roots;
use omo_computer_session::Session;
use serde::de::DeserializeOwned;
use serde_json::{json, Value};
use tempfile::TempDir;

use super::kit::{assembled, Mac, WINDOW};
use crate::guard::tests::kit::{chord_k, escape_with, CHORD_FLAGS};

fn params<T: DeserializeOwned>(value: Value) -> T {
    serde_json::from_value(value).expect("params")
}

fn opened(consent: Value) -> (Session, Mac, TempDir) {
    let (backend, guard, mac) = assembled(Placement::Current);
    mac.tick.store(1, Ordering::SeqCst);
    let home = tempfile::tempdir().expect("home");
    let roots = Roots {
        state: home.path().join("state"),
        runtime: home.path().join("runtime"),
    };
    let mut session = Session::for_roots(Box::new(backend.with_host_consent(consent)), &roots);
    session.set_input_guard(Box::new(guard));
    session
        .open(params(json!({"reportMode": "object"})))
        .expect("open");
    (session, mac, home)
}

fn armed(consent: Value) -> (Session, Mac, TempDir) {
    let (mut session, mac, home) = opened(consent);
    session.stop_path_start(params(json!({})));
    (session, mac, home)
}

fn click(session: &mut Session) -> Result<(), String> {
    let target = WINDOW.to_string();
    let frame = session.capture_frame(&target, true, None).expect("frame");
    let click = json!({"target": target, "x": 50, "y": 100, "frameId": frame.frame_id});
    match session.click(params(click)) {
        Ok(_) => Ok(()),
        Err(refused) => Err(refused.refusal.code.wire().to_owned()),
    }
}

#[test]
fn the_chord_stops_a_session_without_a_relay_or_a_lease() {
    let (mut session, mac, _home) = armed(json!({"stopHotkey": null}));
    assert_eq!(session.stop_path_status().stop_path, "global");
    click(&mut session).expect("admitted");
    assert!(
        mac.user.send(0, escape_with(CHORD_FLAGS)),
        "the user keeps the key"
    );
    assert_eq!(click(&mut session), Err("Suspended".to_owned()));
}

#[test]
fn the_configured_chord_ends_a_lease_at_once_and_stops_the_session() {
    let consent = json!({"stopHotkey": "ctrl+opt+k", "foregroundInputLock": true});
    let (mut session, mac, _home) = armed(consent);
    session.control_grant(params(json!({"reason": "test"})));
    session.control_acquire().expect("lease");
    assert!(
        mac.marks()[0].ends_with("ctrl+alt+k"),
        "the border names it"
    );
    assert!(!mac.user.send(0, chord_k()), "withheld under the lease");
    assert!(!session.holds_lease());
    assert_eq!(click(&mut session), Err("Suspended".to_owned()));
}

#[test]
fn a_deaf_listener_refuses_input_and_names_what_is_wrong_now() {
    let (mut session, mac, _home) = opened(json!({"stopHotkey": null}));
    mac.user.secure.store(true, Ordering::SeqCst);
    session.stop_path_start(params(json!({})));
    assert_eq!(click(&mut session), Err("StopPathUnavailable".to_owned()));
    let told = |session: &mut Session| {
        session.stop_path_heartbeat();
        let stop = serde_json::to_value(session.capabilities()).expect("json")["stopPath"].clone();
        (stop["deaf"].clone(), stop["deafReason"].clone())
    };
    assert_eq!(
        told(&mut session),
        (json!(true), json!("secure-input-active"))
    );
    mac.user.secure.store(false, Ordering::SeqCst);
    mac.user.untrusted.store(true, Ordering::SeqCst);
    assert_eq!(
        told(&mut session),
        (json!(true), json!("hook-install-failed"))
    );
    let diagnosed = session.diagnose().expect("diagnosis").stop_path;
    assert!(diagnosed.deaf);
    assert_eq!(diagnosed.deaf_reason, Some(DeafReason::HookInstallFailed));
}
