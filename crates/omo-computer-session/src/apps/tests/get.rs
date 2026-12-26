//! What one `apps.get` finds, opens, reserves and refuses.

use super::*;

#[test]
fn a_listed_app_is_reserved_and_read_without_any_effect() {
    let mut desk = desk(&json!({}), None);
    let app = desk.get(json!({ "name": "notes" })).expect("handle");
    assert_eq!((app.window.id.as_str(), app.reused), ("101", false));
    assert!(app.launch.is_none());
    assert!(app
        .observation
        .tree
        .is_some_and(|tree| tree.contains("Save")));
    assert_eq!(desk.reserved(), ["101"]);
    assert_eq!(desk.effects(), Vec::<String>::new());
    assert!(!desk.session.holds_lease());
    desk.type_on(&app.id).expect("input through the handle");
    assert_eq!(desk.effects().len(), 1);
}

#[test]
fn a_closed_app_is_opened_in_the_background_once_and_audited() {
    let mut desk = desk(&json!({}), None);
    let app = desk.get(json!({ "name": "Safari" })).expect("handle");
    assert_eq!(app.window.id, "201");
    assert!(!app.window.focused, "the user keeps the focus");
    let launch = app.launch.expect("the report of opening it");
    assert_eq!(launch.audit_ids().len(), 1);
    assert_eq!(desk.effects(), ["open_app app=com.apple.Safari"]);
    assert!(!desk.session.holds_lease());
    let again = desk.get(json!({ "name": "Safari" })).expect("handle");
    assert_eq!((again.id, again.reused), (app.id, true));
    assert_eq!(desk.effects().len(), 1, "a held app is not opened again");
}

#[test]
fn an_app_listed_under_another_name_is_found_and_not_opened() {
    let mut desk = desk(
        &json!({ "windows": [window("101", "com.apple.Safari", 7, true)] }),
        None,
    );
    let app = desk.get(json!({ "name": "Safari" })).expect("handle");
    assert_eq!((app.window.id.as_str(), app.launch), ("101", None));
    assert_eq!(desk.effects(), Vec::<String>::new());
}

#[test]
fn a_chosen_window_that_is_gone_does_not_open_the_app() {
    let mut desk = desk(&json!({}), None);
    let refused = desk
        .get(json!({ "name": "Safari", "window": "201" }))
        .expect_err("refused");
    assert_eq!(why(&refused).0, EngineCode::WindowNotFound);
    assert_eq!(desk.effects(), Vec::<String>::new());
}

#[test]
fn an_app_only_the_user_can_open_refuses_and_leaves_the_session_usable() {
    let mut desk = desk(&json!({}), None);
    let refused = desk.get(json!({ "name": "Kiosk" })).expect_err("refused");
    assert_eq!(
        why(&refused),
        (EngineCode::Internal, Some(Reason::LaunchNeedsUser))
    );
    let unknown = desk.get(json!({ "name": "Nowhere" })).expect_err("refused");
    assert_eq!(
        why(&unknown),
        (EngineCode::InvalidTarget, Some(Reason::AppUnknown))
    );
    assert_eq!(desk.effects(), Vec::<String>::new());
    assert_eq!(desk.reserved(), Vec::<String>::new());
    desk.type_on("101").expect("input still goes");
}

#[test]
fn two_fitting_windows_ask_for_a_choice_and_the_choice_is_kept() {
    let mut desk = desk(&two_safari_windows(), None);
    let refused = desk.get(json!({ "name": "Safari" })).expect_err("refused");
    assert_eq!(
        why(&refused),
        (EngineCode::InvalidTarget, Some(Reason::Ambiguous))
    );
    let detail = refused.detail.expect("candidates");
    let ids: Vec<&Value> = detail["candidates"]
        .as_array()
        .expect("a list")
        .iter()
        .map(|row| &row["id"])
        .collect();
    assert_eq!(ids, ["101", "102"]);
    assert_eq!(desk.effects(), Vec::<String>::new());
    assert_eq!(desk.reserved(), Vec::<String>::new());

    let chosen = desk
        .get(json!({ "name": "Safari", "window": "102" }))
        .expect("handle");
    let again = desk.get(json!({ "name": "Safari" })).expect("handle");
    assert_eq!((again.id, again.reused), (chosen.id, true));
    let wrong = desk
        .get(json!({ "name": "Safari", "window": "999" }))
        .expect_err("refused");
    assert_eq!(why(&wrong).0, EngineCode::WindowNotFound);
}

/// macOS lists windows that an app keeps and draws nowhere, some as wide as its menu bar.
#[test]
fn a_window_that_nobody_can_see_is_no_choice() {
    let mut unseen = window("103", "Safari", 9, false);
    unseen["hidden"] = json!(true);
    unseen["title"] = json!("");
    let shown = window("101", "Safari", 9, false);
    let tree = json!({ "role": "window", "title": "one" });
    let ax = json!({ "101": tree, "103": tree });
    let mut one = desk(
        &json!({ "windows": [shown, unseen], "ax": ax, "apps": [] }),
        None,
    );
    let app = one
        .get(json!({ "name": "Safari" }))
        .expect("the one window");
    assert_eq!(app.window.id, "101");
    let mut named = unseen.clone();
    named["title"] = json!("Behind");
    let mut two = desk(
        &json!({ "windows": [shown, named], "ax": ax, "apps": [] }),
        None,
    );
    let refused = two.get(json!({ "name": "Safari" })).expect_err("refused");
    assert_eq!(why(&refused).1, Some(Reason::Ambiguous));
}

#[test]
fn an_app_that_opens_two_windows_reports_the_open_beside_the_candidates() {
    let apps = json!([{ "app": "Safari", "windows": [
        window("201", "Safari", 9, false), window("202", "Safari", 9, false)] }]);
    let mut desk = desk(&json!({ "apps": apps }), None);
    let refused = desk.get(json!({ "name": "Safari" })).expect_err("refused");
    assert_eq!(why(&refused).1, Some(Reason::Ambiguous));
    let detail = refused.detail.expect("detail");
    assert_eq!(detail["candidates"].as_array().map(Vec::len), Some(2));
    assert_eq!(
        detail["report"]["auditIds"].as_array().map(Vec::len),
        Some(1)
    );
    assert_eq!(desk.reserved(), Vec::<String>::new());
}

/// What a backend answers before its row brings a launcher.
#[test]
fn a_backend_without_a_launcher_leaves_opening_to_the_user() {
    struct Bare;
    impl Backend for Bare {
        fn windows(&mut self, _: &WindowFilter) -> BackendResult<WindowList> {
            Ok(WindowList {
                windows: Vec::new(),
                truncated: false,
            })
        }
    }
    let mut session = Session::new(Box::new(Bare));
    session
        .open(params(json!({ "reportMode": "object" })))
        .expect("open");
    let refused = session
        .get_app(params(json!({ "name": "Notes" })))
        .expect_err("refused");
    assert_eq!(
        why(&refused),
        (EngineCode::Internal, Some(Reason::LaunchNeedsUser))
    );
}

/// The user's own limits decide before the desktop is touched and before titles are shown.
#[test]
fn an_app_the_user_keeps_out_is_neither_opened_nor_listed_as_a_choice() {
    let deny = |app: &str| json!({ "stopHotkey": null, "apps": { "allow": [], "deny": [app] } });
    let mut closed = desk(&json!({ "consent": deny("com.apple.Safari") }), None);
    let refused = closed
        .get(json!({ "name": "Safari" }))
        .expect_err("refused");
    assert_eq!(why(&refused).1, Some(Reason::DeniedApp));
    assert_eq!(closed.effects(), Vec::<String>::new());

    let mut open = desk(&json!({ "consent": deny("Notes") }), None);
    let refused = open.get(json!({ "name": "Notes" })).expect_err("refused");
    assert_eq!(why(&refused).1, Some(Reason::DeniedApp));
    assert_eq!(open.reserved(), Vec::<String>::new());

    let mut extra = two_safari_windows();
    extra["consent"] = deny("Safari");
    let mut listed = desk(&extra, None);
    let refused = listed
        .get(json!({ "name": "Safari" }))
        .expect_err("refused");
    assert_eq!(why(&refused).1, Some(Reason::DeniedApp));
    assert!(refused
        .detail
        .is_some_and(|detail| detail.get("candidates").is_none()));
}

#[test]
fn the_system_search_is_no_app_to_get() {
    let apps = json!([{ "app": "com.apple.Spotlight", "name": "Spotlight",
        "windows": [window("201", "com.apple.Spotlight", 9, false)] }]);
    let macos = Guard::in_memory().with_table(ProtectedTable::of(Os::Macos));
    let mut desk = desk_under(macos, &json!({ "apps": apps }), None);
    let refused = desk
        .get(json!({ "name": "Spotlight" }))
        .expect_err("refused");
    assert_eq!(
        why(&refused),
        (EngineCode::InvalidTarget, Some(Reason::ProtectedSurface))
    );
    assert_eq!(desk.effects(), Vec::<String>::new());
}

#[test]
fn a_window_that_cannot_be_read_is_not_left_reserved() {
    let mut desk = desk(&json!({ "ax": {} }), None);
    desk.get(json!({ "name": "Notes" })).expect_err("no read");
    assert_eq!(desk.reserved(), Vec::<String>::new());
}

/// With a handle for each of two windows the name alone does not say which one is meant.
#[test]
fn two_held_windows_ask_for_a_choice_until_only_one_handle_fits() {
    let mut extra = two_safari_windows();
    // A third window nobody asked for: it is a candidate, and no reason to ask when one handle fits.
    let third = window("103", "Safari", 7, false);
    extra["windows"].as_array_mut().expect("a list").push(third);
    extra["target_exit"] = json!([{ "after_call": "click", "nth": 1, "window": "101" }]);
    let mut desk = desk(&extra, None);
    let [one, two] = ["101", "102"].map(|id| {
        desk.get(json!({ "name": "Safari", "window": id }))
            .expect("handle")
    });
    let refused = desk.get(json!({ "name": "Safari" })).expect_err("refused");
    assert_eq!(
        why(&refused),
        (EngineCode::InvalidTarget, Some(Reason::Ambiguous))
    );
    let candidates = refused.detail.expect("candidates")["candidates"].clone();
    assert_eq!(candidates.as_array().map(Vec::len), Some(3));
    for held in [&one, &two] {
        let again = desk
            .get(json!({ "name": "Safari", "window": held.window.id }))
            .expect("the choice");
        assert_eq!((&again.id, again.reused), (&held.id, true));
    }

    desk.session
        .capture_frame("101", true, None)
        .expect("a frame");
    desk.session
        .click(params(json!({ "target": "101", "x": 3, "y": 4 })))
        .map(drop)
        .unwrap_or_default();
    let left = desk.get(json!({ "name": "Safari" })).expect("one is left");
    assert_eq!((left.id, left.reused), (two.id, true));
}

/// One window has one handle in a turn, whichever of the app's names it was asked for by.
/// Windows are listed under the app key, which is not the name the user knows.
#[test]
fn a_choice_made_under_the_display_name_is_kept_for_that_name() {
    let mut extra = two_safari_windows();
    for row in extra["windows"].as_array_mut().expect("windows") {
        row["app"] = json!("com.apple.Safari");
    }
    extra["apps"] = json!([{ "app": "com.apple.Safari", "name": "Safari", "pid": 7 }]);
    let mut desk = desk(&extra, None);
    let chosen = desk
        .get(json!({ "name": "Safari", "window": "102" }))
        .expect("handle");
    let again = desk.get(json!({ "name": "Safari" })).expect("handle");
    assert_eq!((again.id, again.reused), (chosen.id, true));
}

/// The fake lists every window under one name, so both are checked here.
#[test]
fn an_app_answers_to_either_of_its_names_in_full() {
    use crate::apps::handle::names;
    for (name, expected) in [
        ("safari", true),
        ("COM.apple.Safari", true),
        ("Saf", false),
        ("com.apple", false),
    ] {
        assert_eq!(
            names(name, "Safari", "com.apple.Safari"),
            expected,
            "{name}"
        );
    }
}

#[test]
fn another_name_of_a_held_app_answers_the_same_handle() {
    let mut desk = desk(
        &json!({ "windows": [window("101", "com.apple.Safari", 7, true)] }),
        None,
    );
    let key = desk
        .get(json!({ "name": "com.apple.Safari" }))
        .expect("handle");
    for name in ["Safari", "com.apple.Safari"] {
        let again = desk.get(json!({ "name": name })).expect("handle");
        assert_eq!((again.id, again.reused), (key.id.clone(), true), "{name}");
    }
}

/// The key is what the next call asks by. The rest describes the user's machine, and one of the
/// apps may be one the user keeps out.
#[test]
fn an_app_name_two_apps_share_lists_only_what_a_choice_needs() {
    let twins = json!([{ "app": "com.one.Notes", "name": "Twin", "pid": 7 },
        { "app": "com.two.Notes", "name": "Twin" }]);
    let consent = json!({ "stopHotkey": null, "apps": { "allow": [], "deny": ["com.one.Notes"] } });
    let paths = json!({ "7": "/home/user/one" });
    let extra = json!({ "apps": twins, "consent": consent, "executable_path": paths });
    let mut desk = desk(&extra, None);
    let refused = desk.get(json!({ "name": "Twin" })).expect_err("refused");
    assert_eq!(
        why(&refused),
        (EngineCode::InvalidTarget, Some(Reason::Ambiguous))
    );
    assert_eq!(
        refused.detail.expect("candidates")["candidates"],
        json!([{ "appKey": "com.one.Notes", "name": "Twin" }, { "appKey": "com.two.Notes", "name": "Twin" }])
    );
    let denied = desk
        .get(json!({ "name": "com.one.Notes" }))
        .expect_err("refused");
    assert_eq!(why(&denied).1, Some(Reason::DeniedApp));
}

#[test]
fn no_app_is_listed_while_computer_use_is_off() {
    let twins = json!([{ "app": "one", "name": "Twin" }, { "app": "two", "name": "Twin" }]);
    let consent = json!({ "stopHotkey": null, "computerUse": false });
    let mut desk = desk(&json!({ "apps": twins, "consent": consent }), None);
    let refused = desk.get(json!({ "name": "Twin" })).expect_err("refused");
    assert_eq!(why(&refused).1, Some(Reason::ConsentOff));
}
