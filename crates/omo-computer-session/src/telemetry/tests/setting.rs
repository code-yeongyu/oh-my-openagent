//! The user's telemetry setting, as `session.open{telemetry}` carries it, against the files.

use std::fs;

use serde_json::{json, Value};

use super::{params, Rig, TELEMETRY_FILE};
use crate::Session;

const EARLIER: &str = "a line of an earlier session\n";

fn leave_files(rig: &Rig) {
    for name in [TELEMETRY_FILE, "telemetry.jsonl.1"] {
        fs::write(rig.dir.path().join(name), EARLIER).expect("earlier file");
    }
}

/// The active file and its rotation; `None` where there is no file.
fn files(rig: &Rig) -> [Option<String>; 2] {
    [TELEMETRY_FILE, "telemetry.jsonl.1"].map(|name| {
        let path = rig.dir.path().join(name);
        path.exists()
            .then(|| fs::read_to_string(path).expect("telemetry file"))
    })
}

fn click(session: &mut Session) {
    session.capture_frame("101", true, None).expect("frame");
    session
        .click(params(json!({"target": "101", "x": 10, "y": 10})))
        .expect("click");
    assert_eq!(session.drain_telemetry().len(), 1, "kept in memory");
}

fn files_after_a_click(rig: &Rig, request: Value) -> [Option<String>; 2] {
    click(&mut rig.open_with(request));
    files(rig)
}

#[test]
fn telemetry_on_adds_the_click_to_the_file() {
    let rig = Rig::new();
    leave_files(&rig);
    let [active, rotated] = files_after_a_click(&rig, json!({"telemetry": true}));
    let active = active.expect("active file");
    assert!(active.starts_with(EARLIER), "{active}");
    assert_eq!(active.lines().count(), 2, "{active}");
    assert_eq!(rotated.as_deref(), Some(EARLIER));
}

#[test]
fn telemetry_off_leaves_no_file() {
    let rig = Rig::new();
    assert_eq!(
        files_after_a_click(&rig, json!({"telemetry": false})),
        [None, None]
    );
}

#[test]
fn telemetry_off_removes_the_files_of_earlier_sessions() {
    let rig = Rig::new();
    leave_files(&rig);
    assert_eq!(
        files_after_a_click(&rig, json!({"telemetry": false})),
        [None, None]
    );
}

#[test]
fn a_client_that_says_nothing_about_telemetry_gets_no_file() {
    let rig = Rig::new();
    assert_eq!(files_after_a_click(&rig, json!({})), [None, None]);
}

#[test]
fn a_client_that_says_nothing_about_telemetry_leaves_earlier_files_alone() {
    let rig = Rig::new();
    leave_files(&rig);
    let earlier = Some(EARLIER.to_owned());
    assert_eq!(
        files_after_a_click(&rig, json!({})),
        [earlier.clone(), earlier]
    );
}

#[test]
fn each_open_of_one_session_applies_its_own_setting() {
    let rig = Rig::new();
    let mut session = rig.open_with(json!({"telemetry": true}));
    click(&mut session);
    assert!(files(&rig)[0].is_some());
    session
        .open(params(json!({"telemetry": false})))
        .expect("opened again");
    click(&mut session);
    assert_eq!(files(&rig), [None, None]);
}
