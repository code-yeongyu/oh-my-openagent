//! `apps.get` over the assembled backend: an application is found by name and opened behind the user's.

use std::sync::{Arc, OnceLock};

use omo_computer_core::backend::cancel::Cancel;
use omo_computer_core::backend::Backend;
use omo_computer_core::error::Reason;
use omo_computer_core::listing::Placement;
use omo_computer_core::report::Disposition;
use serde_json::json;

use super::acts::{named, why, working};
use super::kit::{assemble, mac, pieces, Fake};
use super::stop::params;
use crate::apps::tests::kit as apps;
use crate::ax::seam::Listed;
use crate::ax::tests::kit::node;
use crate::backend::Pieces;
use crate::capture::tests::kit::window;
use crate::guard::tests::kit::{escape_with, CHORD_FLAGS};

const EDITOR: &str = "com.example.app300";
const EDITOR_WINDOW: u32 = 300;

/// The editor is installed; whether it shows a window once it is asked for one.
fn with_editor(parts: &mut Pieces<Fake>, mut desk: apps::Mac, shows: bool) {
    let path = "/Applications/Editor.app";
    desk.installed = vec![apps::bundle(EDITOR, path)];
    let os = parts.capture.os_mut();
    os.starts.insert(apps::APP, 1);
    let opened = Arc::clone(&os.opened);
    if shows {
        desk = desk.after(200, move |desk| {
            if desk.running.iter().all(|(pid, _)| *pid != apps::APP) {
                desk.starts(apps::APP);
            }
            desk.shows(apps::APP, EDITOR_WINDOW);
            let drawn = window(EDITOR_WINDOW, apps::APP);
            opened.lock().expect("opened").push(drawn);
        });
    }
    let root = u64::from(EDITOR_WINDOW) * 10;
    parts.ax.window(EDITOR_WINDOW, apps::APP, 1, root);
    parts.ax.add(root, node("AXWindow"), vec![root + 1]);
    let text = named("AXTextArea", "Text", Some("draft"));
    parts.ax.add(root + 1, text, Vec::new());
    parts.ax.launching = Some(Box::new(desk));
}

#[test]
fn a_closed_application_is_opened_behind_the_users_and_reserved() {
    for desk in [apps::Mac::idle(), apps::Mac::windowless()] {
        let (mut session, mac, _home) = working(|_, parts| with_editor(parts, desk, true));
        let app = session
            .get_app(params(json!({ "name": "Editor" })))
            .expect("a handle");
        assert_eq!(app.window.id, EDITOR_WINDOW.to_string());
        assert_eq!(app.window.app_key, EDITOR);
        assert!(app.observation.tree.expect("a tree").contains("draft"));
        let launch = app.launch.expect("the report of opening it");
        assert_eq!(launch.audit_ids().len(), 1);
        assert!(!session.holds_lease());
        assert!(!mac.marks().iter().any(|mark| mark == "show"), "no lease");
        let again = session.get_app(params(json!({ "name": "Editor" })));
        assert!(again.expect("the same handle").reused);
    }
}

/// The application is open, and accessibility answers it in place of its window.
#[test]
fn the_first_call_of_a_session_that_names_no_window_is_refused_with_the_cause() {
    let (mut session, mac, _home) = working(|_, parts| parts.ax.listed = Some(Listed::Application));
    let refused = session
        .get_app(params(json!({ "name": "Fixture" })))
        .expect_err("no window can be read");
    let cause = Some(Reason::AxAnswersApplication);
    assert_eq!(why(&refused), ("AxFailed", cause));
    assert!(!session.holds_lease());
    assert!(!mac.marks().iter().any(|mark| mark == "show"));
}

#[test]
fn an_application_that_cannot_be_opened_leaves_no_handle_and_says_whether_it_was_asked() {
    // It takes the front from the user, who gets it back.
    let rude = apps::Mac::idle().after(100, |desk| {
        desk.starts(apps::APP);
        desk.front = Some(apps::APP);
    });
    let mut unlaunchable = apps::Mac::idle();
    unlaunchable.launchable = false;
    let uncertain = Some(Disposition::UNCERTAIN_UNSAFE);
    let rows = [
        (
            unlaunchable,
            "Internal",
            Some(Reason::LaunchNeedsUser),
            None,
        ),
        (apps::Mac::idle(), "AxUnconfirmed", None, uncertain),
        (rude, "InputFailed", None, uncertain),
    ];
    for (desk, code, reason, interrupted) in rows {
        let (mut session, _mac, _home) = working(|_, parts| with_editor(parts, desk, false));
        let refused = session.get_app(params(json!({ "name": "Editor" })));
        let refused = refused.expect_err(code);
        assert_eq!(why(&refused), (code, reason));
        assert_eq!(refused.interrupted, interrupted, "{code}");
    }
    let (mut session, _mac, _home) = working(|_, _| {});
    let refused = session.get_app(params(json!({ "name": "Editor" })));
    assert_eq!(
        refused
            .expect_err("nobody knows who is in front")
            .refusal
            .reason,
        Some(Reason::LaunchNeedsUser)
    );
}

/// The user's stop or the host's cancel comes while the menus of the application are read.
#[test]
fn a_call_that_ends_before_the_application_is_asked_asks_it_nothing() {
    for is_stop in [true, false] {
        let ended = Arc::new(OnceLock::new());
        let cancel = Arc::clone(&ended);
        let (mut session, _mac, _home) = working(|mac, parts| {
            let user = mac.user.clone();
            let mut desk = apps::Mac::windowless();
            desk.during_menu = Some(Box::new(move |_| {
                if is_stop {
                    assert!(user.send(0, escape_with(CHORD_FLAGS)), "the user keeps it");
                } else {
                    let cancel: &Cancel = cancel.get().expect("the session's");
                    cancel.request();
                }
            }));
            with_editor(parts, desk, true);
        });
        assert!(ended.set(session.cancel_handle()).is_ok());
        let refused = session.get_app(params(json!({ "name": "Editor" })));
        let refused = refused.expect_err("ended");
        let code = if is_stop { "Suspended" } else { "Cancelled" };
        assert_eq!(refused.refusal.code.wire(), code);
        session.call_over();
        let listed = session.windows(params(json!({}))).expect("a list");
        let listed = serde_json::to_value(listed).expect("json").to_string();
        assert!(!listed.contains(EDITOR), "nothing was opened: {listed}");
    }
}

#[test]
fn only_the_application_the_last_search_found_is_opened() {
    let mac = mac();
    let mut parts = pieces(&mac, Placement::Current);
    with_editor(&mut parts, apps::Mac::idle(), true);
    let (mut backend, _guard) = assemble(&mac, parts);
    let launcher = backend.launcher().expect("a launcher");
    let found = launcher.find("editor").expect("found");
    let [app] = found.as_slice() else {
        panic!("one application: {found:?}")
    };
    let exchange = |backend: &super::kit::Backend, executable: &str| {
        let mut ax = backend.ax.lock();
        let desk = ax.server_mut().launching.as_mut().expect("a desktop");
        assert!(desk.is_untouched());
        executable.clone_into(&mut desk.installed[0].executable);
    };
    let started = omo_computer_core::listing::AppInfo {
        pid: Some(apps::APP),
        ..app.clone()
    };
    let refused = launcher
        .open(&started)
        .expect_err("another answer than the search's");
    assert_eq!(refused.reason, Some(Reason::AppUnknown));
    exchange(&backend, "/tmp/other");
    let refused = backend.launcher().expect("a launcher").open(app);
    let refused = refused.expect_err("another program at the same path");
    assert_eq!(refused.reason, Some(Reason::AppUnknown));
    exchange(&backend, "/tmp/other");
    let launcher = backend.launcher().expect("a launcher");
    assert!(launcher.find("Nowhere").expect("read").is_empty());
    let refused = launcher.open(app).expect_err("not found any more");
    assert_eq!(refused.reason, Some(Reason::AppUnknown));
}
