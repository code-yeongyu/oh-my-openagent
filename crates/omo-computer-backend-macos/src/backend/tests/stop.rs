//! The user's stop chord, heard by a real session over the assembled backend, with no host relay.

use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};

use omo_computer_core::capabilities::DeafReason;
use omo_computer_core::listing::Placement;
use omo_computer_core::paths::Roots;
use omo_computer_core::results::ConsentFault;
use omo_computer_session::consent::ConsentSource;
use omo_computer_session::Session;
use serde::de::DeserializeOwned;
use serde_json::{json, Value};
use tempfile::TempDir;

use super::kit::{assemble, mac, pieces, Fake, Mac, PID, WINDOW};
use crate::backend::Pieces;
use crate::guard::tests::kit::{chord_k, escape_with, CHORD_FLAGS};

pub(super) fn params<T: DeserializeOwned>(value: Value) -> T {
    serde_json::from_value(value).expect("params")
}

fn opened(consent: Value) -> (Session, Mac, TempDir) {
    let home = tempfile::tempdir().expect("home");
    let (session, mac) = engine(consent, &home);
    (session, mac, home)
}

fn engine(consent: Value, home: &TempDir) -> (Session, Mac) {
    engine_on(consent, home, |_, _| {})
}

/// What one engine process has: its session, its guard and its listener, over the user's state and the
/// Mac as `change` leaves it.
pub(super) fn engine_on(
    consent: Value,
    home: &TempDir,
    change: impl FnOnce(&Mac, &mut Pieces<Fake>),
) -> (Session, Mac) {
    let mac = mac();
    let mut parts = pieces(&mac, Placement::Current);
    change(&mac, &mut parts);
    // Its window has the keyboard: typing on the desktop asks for that.
    let os = parts.capture.os_mut();
    os.frontmost = Some(PID);
    os.ax.entry(WINDOW).or_default().focused_in_app = true;
    let (backend, guard) = assemble(&mac, parts);
    mac.tick.store(1, Ordering::SeqCst);
    let mut session =
        Session::for_roots(Box::new(backend.with_host_consent(consent)), &roots(home));
    session.set_input_guard(Box::new(guard));
    // Refused while the user's stop stands.
    let opened = session.open(params(json!({"reportMode": "object"})));
    assert_eq!(opened.is_err(), roots(home).stop_marker().exists());
    (session, mac)
}

fn roots(home: &TempDir) -> Roots {
    Roots {
        state: home.path().join("state"),
        runtime: home.path().join("runtime"),
    }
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

/// The user resumes by lifting the stop, and the host starts another engine.
#[test]
fn a_press_under_a_lease_stops_once_and_not_again_after_the_user_resumed() {
    let consent = json!({"stopHotkey": null});
    let (mut session, mac, home) = armed(consent.clone());
    session.control_grant(params(json!({"reason": "test"})));
    session.control_acquire().expect("lease");
    assert_eq!(mac.user.taps(), 2, "the guard's and the listener's");
    assert!(!mac.user.send(0, escape_with(CHORD_FLAGS)), "withheld");
    assert!(!session.holds_lease());
    assert_eq!(click(&mut session), Err("Suspended".to_owned()));
    drop(session);
    let (_stopped, _) = engine(consent.clone(), &home);
    std::fs::remove_file(roots(&home).stop_marker()).expect("the user resumes");
    let (mut resumed, _mac) = engine(consent, &home);
    resumed.stop_path_start(params(json!({})));
    for _ in 0..2 {
        click(&mut resumed).expect("no second stop");
    }
}

/// The host's file as the session reads it: what stands there at the `n`th look.
struct Written<F>(u32, F);

impl<F: FnMut(u32) -> Value + Send> ConsentSource for Written<F> {
    fn read(&mut self) -> Result<Value, ConsentFault> {
        self.0 += 1;
        Ok((self.1)(self.0))
    }
}

fn following(at_look: impl FnMut(u32) -> Value + Send + 'static) -> (Session, Mac, TempDir) {
    let (mut session, mac, home) = opened(json!({"stopHotkey": null}));
    session.set_consent_source(Box::new(Written(0, at_look)));
    session
        .open(params(json!({"reportMode": "object"})))
        .expect("open");
    session.stop_path_start(params(json!({})));
    (session, mac, home)
}

/// A file the test rewrites.
fn rewritten() -> (Arc<Mutex<Value>>, impl FnMut(u32) -> Value + Send) {
    let file = Arc::new(Mutex::new(json!({"stopHotkey": null})));
    let read = Arc::clone(&file);
    (file, move |_| read.lock().expect("file").clone())
}

#[test]
fn a_press_of_the_old_chord_still_stops_after_the_user_chose_another() {
    let (file, read) = rewritten();
    let (mut session, mac, _home) = following(read);
    assert!(mac.user.send(0, escape_with(CHORD_FLAGS)));
    *file.lock().expect("file") = json!({"stopHotkey": "ctrl+opt+k"});
    assert_eq!(click(&mut session), Err("Suspended".to_owned()));
}

#[test]
fn a_new_chord_is_armed_while_a_lease_waits_and_the_old_one_no_longer_stops() {
    let (file, read) = rewritten();
    let (mut session, mac, _home) = following(read);
    session.control_grant(params(json!({"reason": "test"})));
    session.control_acquire().expect("lease");
    *file.lock().expect("file") = json!({"stopHotkey": "ctrl+opt+k", "foregroundInputLock": true});
    assert!(session.holds_lease(), "the engine's wake, and no request");
    session.control_release();
    assert!(mac.user.send(0, escape_with(CHORD_FLAGS)));
    click(&mut session).expect("the old chord is an ordinary key");
    assert!(mac.user.send(1, chord_k()));
    assert_eq!(click(&mut session), Err("Suspended".to_owned()));
}

#[test]
fn a_new_chord_is_armed_between_two_characters_and_stops_the_text() {
    let mac = Arc::new(Mutex::new(None::<Mac>));
    let user = Arc::clone(&mac);
    let mut changed = 0;
    let (mut session, desktop, _home) = following(move |_| {
        let user = user.lock().expect("user");
        let Some(user) = user.as_ref() else {
            return json!({"stopHotkey": null});
        };
        changed += 1;
        // Long enough into the text that no call can have read it first.
        if changed < 60 {
            return json!({"stopHotkey": null});
        }
        if changed == 80 {
            assert!(!user.user.send(0, chord_k()), "withheld by the guard");
        }
        json!({"stopHotkey": "ctrl+opt+k"})
    });
    session.control_grant(params(json!({"reason": "test"})));
    session.control_acquire().expect("lease");
    *mac.lock().expect("mac") = Some(desktop);
    let text = "a".repeat(200);
    let call = params(json!({"target": "desktop", "text": text}));
    let refused = session.type_text(call).expect_err("stopped");
    assert_eq!(refused.refusal.code.wire(), "Suspended", "{refused:?}");
    let sent = refused.stamps.delivered.expect("it had begun").count;
    assert!((40..100).contains(&sent), "{sent}");
}
