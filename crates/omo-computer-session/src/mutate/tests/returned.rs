//! `press`: Return in a browser's address field is reported by what the page did, within a bound.
use super::{cell::object, params, wire, Run, SCENARIO};
use crate::Session;
use omo_computer_backend_fake::{FakeBackend, Persona};
use omo_computer_core::ax::AxReader;
use omo_computer_core::backend::{
    Backend, BackendResult, CaptureOptions, Delivered, EpochSource, FrameBytes, PermissionProbe,
    Route, StopListener, TaggedInput, Target, WindowFilter, WindowList,
};
use omo_computer_core::capabilities::Capabilities;
use omo_computer_core::report::{ActionReport, Delivery, Effect, EvidenceKind};
use omo_computer_core::results::DisplayInfo;
use omo_computer_core::settle_profile::SettleRegime;
use serde_json::{json, Value};

/// A window with an address field that holds the focus, a page, and a field inside the page.
fn browser(loads: Value) -> Value {
    let mut scenario: Value = serde_json::from_str(SCENARIO).expect("fixture");
    scenario["ax"]["101"]["on_return"] = loads;
    scenario["ax"]["101"]["children"] = json!([
        { "role": "textfield", "title": "Smart search", "value": "example.com", "focused": true },
        { "role": "webarea", "title": "Old page", "children": [
            { "role": "textfield", "title": "Query", "value": "" }
        ] }
    ]);
    scenario
}

fn opened(run: &Run, scenario: &Value) -> Session {
    object(Box::new(
        run.fake_of(&scenario.to_string(), Persona::host()),
    ))
}

fn press(session: &mut Session, chord: &str) -> ActionReport {
    session
        .press_key(params(json!({ "target": "101", "chord": chord })))
        .expect("sent")
        .0
        .expect("report")
}

fn blocked(session: &mut Session) -> bool {
    match session.type_text(params(json!({ "target": "101", "text": "next" }))) {
        Ok(_) => false,
        Err(refused) => wire(&refused).1 == Some("needs_observe"),
    }
}

#[test]
fn a_page_that_changed_is_observed_and_the_cell_goes_on() {
    let loads = [
        // During the settle, and long after it.
        json!([{ "title": "New page", "after_ms": 100, "event": "AXTitleChanged" }]),
        json!([{ "title": "New page", "after_ms": 1500, "event": "AXTitleChanged" }]),
        // A change no event told of.
        json!([{ "title": "New page", "after_ms": 1500 }]),
    ];
    for load in loads {
        let run = Run::new();
        let mut session = opened(&run, &browser(load.clone()));
        let report = press(&mut session, "Return");
        assert_eq!(report.effect(), Effect::Observed, "{load}: {report:?}");
        let [read] = report.evidence() else {
            panic!("one read: {report:?}")
        };
        assert!(
            read.value().expect("the page").contains("New page"),
            "{load}"
        );
        assert!(
            read.baseline().expect("the page").contains("Old page"),
            "{load}"
        );
        let settle = report.settle().expect("a settle");
        assert_eq!(settle.regime, Some(SettleRegime::Navigation), "{load}");
        assert!(report.cell_stop().is_none());
        assert!(!blocked(&mut session), "{load}");
    }
}

/// A title that changes by itself reads like a new page. The report says what changed and claims
/// no more than that it saw it, for the key and for text that ends with a Return.
#[test]
fn a_title_that_changes_by_itself_is_observed_and_never_confirmed() {
    let mut counter = browser(json!([]));
    let mut later = counter["ax"]["101"].clone();
    later["children"][1]["title"] = json!("(1) Old page");
    counter["ax_versions"] = json!({ "101": [later] });
    for typed in [false, true] {
        let run = Run::new();
        let mut session = opened(&run, &counter);
        let report = if typed {
            let text = json!({ "target": "101", "text": "example.org\n" });
            let sent = session.type_text(params(text)).expect("sent");
            sent.0.expect("report")
        } else {
            press(&mut session, "enter")
        };
        assert_eq!(report.effect(), Effect::Observed, "typed: {typed}");
        assert_eq!(
            report.disposition().delivery(),
            Delivery::DeliveredUnverified,
            "typed: {typed}"
        );
        let [read] = report.evidence() else {
            panic!("one read: {report:?}")
        };
        assert!(!read.is_receipt() && read.intended().is_none());
        assert!(read.value().expect("now").ends_with("(1) Old page"));
        assert!(read.baseline().expect("before").ends_with("| Old page"));
    }
}

/// Nothing tells these loads from one the Return started, so they do not prove it did anything.
#[test]
fn a_load_the_return_may_not_have_started_proves_nothing() {
    let event = |t_ms: u64| json!({ "t_ms": t_ms, "window": "101", "kind": "AXLoadComplete" });
    let busy = |t_ms: u64, busy: bool| json!({ "t_ms": t_ms, "window": "101", "busy": busy, "indicator": "spinner" });
    let reload = json!([{ "after_ms": 300, "event": "AXLoadComplete", "indicator": "spinner" }]);
    // A frame, or a page that was loading without an indicator.
    let mut unannounced = browser(json!([]));
    unannounced["ax_notification_timeline"] = json!([event(900)]);
    // The page was loading when the call came, and the send waited for its indicator.
    let mut waited = browser(reload.clone());
    waited["busy_timeline"] = json!([busy(0, true), busy(200, false)]);
    // A load ended right before the send; its frames may still come.
    let mut just_loaded = browser(reload);
    just_loaded["ax_notification_timeline"] = json!([event(0)]);
    // The indicator came up between the gate and the key: even a new title may be that load's.
    let mut loading = browser(json!([{ "after_ms": 300, "title": "New page" }]));
    loading["ax_node_count"] = json!({ "101": 1000 });
    loading["busy_timeline"] = json!([busy(5, true), busy(250, false)]);
    for (name, scenario) in [
        ("unannounced", unannounced),
        ("waited", waited),
        ("just loaded", just_loaded),
        ("loading", loading),
    ] {
        let run = Run::new();
        let mut session = opened(&run, &scenario);
        let report = press(&mut session, "enter");
        assert_eq!(report.effect(), Effect::Unverifiable, "{name}: {report:?}");
        assert_eq!(report.disposition().delivery(), Delivery::Unknown, "{name}");
        assert!(report.cell_stop().is_some(), "{name}");
    }
}

#[test]
fn a_reload_that_began_after_the_return_is_observed_by_its_event() {
    for after_ms in [100, 1500] {
        let run = Run::new();
        let load =
            json!([{ "after_ms": after_ms, "event": "AXLoadComplete", "indicator": "spinner" }]);
        let report = press(&mut opened(&run, &browser(load)), "enter");
        assert_eq!(report.effect(), Effect::Observed, "{after_ms}");
        assert_eq!(report.evidence()[0].kind(), EvidenceKind::AxNotification);
    }
}

/// Only a load makes the time before the key unclear, not everything the window tells.
#[test]
fn another_event_before_the_return_does_not_hide_the_load_after_it() {
    let load = json!([{ "after_ms": 1500, "event": "AXLoadComplete", "indicator": "spinner" }]);
    let mut scenario = browser(load);
    scenario["ax_notification_timeline"] =
        json!([{ "t_ms": 0, "window": "101", "kind": "AXValueChanged" }]);
    let run = Run::new();
    let report = press(&mut opened(&run, &scenario), "enter");
    assert_eq!(report.effect(), Effect::Observed);
}

/// The address field completes what was typed; the page below it is still the old one.
#[test]
fn a_new_text_in_the_address_field_is_no_new_page() {
    let mut scenario = browser(json!([]));
    let mut later = scenario["ax"]["101"].clone();
    later["children"][0]["value"] = json!("example.com/completed");
    scenario["ax_versions"] = json!({ "101": [later] });
    let run = Run::new();
    let report = press(&mut opened(&run, &scenario), "enter");
    assert_eq!(report.effect(), Effect::SuspectedNoop, "{report:?}");
}

/// A desktop that tells of no change: one read after the key, and no claim that nothing happened.
struct Silent(FakeBackend);

impl Backend for Silent {
    fn capabilities(&self) -> Capabilities {
        self.0.capabilities()
    }
    fn windows(&mut self, filter: &WindowFilter) -> BackendResult<WindowList> {
        self.0.windows(filter)
    }
    fn displays(&mut self) -> BackendResult<Vec<DisplayInfo>> {
        self.0.displays()
    }
    fn capture(&mut self, target: &Target, options: &CaptureOptions) -> BackendResult<FrameBytes> {
        self.0.capture(target, options)
    }
    fn post_input(&mut self, input: &TaggedInput, route: Route) -> BackendResult<Delivered> {
        self.0.post_input(input, route)
    }
    fn stop_listener(&mut self) -> BackendResult<Box<dyn StopListener>> {
        self.0.stop_listener()
    }
    fn probe_permissions(&self) -> PermissionProbe {
        self.0.probe_permissions()
    }
    fn epoch_source(&mut self) -> Box<dyn EpochSource> {
        self.0.epoch_source()
    }
    fn ax_reader(&mut self) -> Option<&mut dyn AxReader> {
        self.0.ax_reader()
    }
    fn host_consent(&self) -> Option<Value> {
        self.0.host_consent()
    }
    fn platform(&self) -> Option<omo_computer_core::report::Platform> {
        self.0.platform()
    }
    fn set_stop_chord(&mut self, chord: Option<&str>) -> BackendResult<()> {
        self.0.set_stop_chord(chord)
    }
}

#[test]
fn without_an_observer_one_read_tells_a_new_page_and_never_that_nothing_happened() {
    for (loads, effect) in [
        (json!([{ "title": "New page" }]), Effect::Observed),
        (json!([]), Effect::Unverifiable),
    ] {
        let run = Run::new();
        let fake = run.fake_of(&browser(loads.clone()).to_string(), Persona::host());
        let report = press(&mut object(Box::new(Silent(fake))), "enter");
        assert_eq!(report.effect(), effect, "{loads}");
    }
}

#[test]
fn a_page_that_did_nothing_at_all_is_a_suspected_noop() {
    let run = Run::new();
    let mut session = opened(&run, &browser(json!([])));
    let report = press(&mut session, "enter");
    assert_eq!(report.effect(), Effect::SuspectedNoop);
    assert!(report.cell_stop().expect("stopped").generation.is_some());
    let sent = run.sink.len();
    assert!(blocked(&mut session));
    assert_eq!(run.sink.len(), sent);
}

/// Something moved, or the page still loads, or it cannot be read: neither a change nor its absence.
#[test]
fn a_page_nobody_can_tell_about_is_unknown_and_stops_the_cell() {
    let moved = browser(json!([{ "after_ms": 100, "event": "AXValueChanged" }]));
    let moved_late = browser(json!([{ "after_ms": 1500, "event": "AXValueChanged" }]));
    // The indicator shows up without an event, once the settle is over.
    let came_and_went = browser(json!([{ "after_ms": 300, "indicator": "spinner" }]));
    let mut loading_late = browser(json!([]));
    loading_late["busy_timeline"] =
        json!([{ "t_ms": 1200, "window": "101", "busy": true, "indicator": "spinner" }]);
    let mut loading = browser(json!([]));
    loading["busy_timeline"] =
        json!([{ "t_ms": 1, "window": "101", "busy": true, "indicator": "spinner" }]);
    loading["delay_ms"] = json!({ "key": 1 });
    let mut closed = browser(json!([]));
    closed["ax_notification_timeline"] = json!([{ "t_ms": 100, "window": "101",
        "kind": "AXUIElementDestroyed", "closes": true }]);
    // The window goes away and nothing says so.
    let mut gone = browser(json!([]));
    gone["target_exit"] = json!([{ "after_call": "key", "nth": 2, "window": "101" }]);
    for (name, scenario) in [
        ("moved", moved),
        ("moved late", moved_late),
        ("loading", loading),
        ("loading late", loading_late),
        ("came and went", came_and_went),
        ("closed", closed),
        ("gone", gone),
    ] {
        let run = Run::new();
        let mut session = opened(&run, &scenario);
        let report = press(&mut session, "enter");
        assert_eq!(report.effect(), Effect::Unverifiable, "{name}: {report:?}");
        assert_eq!(report.disposition().delivery(), Delivery::Unknown, "{name}");
        assert!(report.cell_stop().is_some(), "{name}");
        assert!(blocked(&mut session), "{name}");
    }
}

/// The cap of the navigation regime bounds the wait, on the backend's own clock.
#[test]
fn the_wait_for_a_page_ends_at_its_bound() {
    let run = Run::new();
    let backend = run.fake_of(&browser(json!([])).to_string(), Persona::host());
    let clock = backend.clock();
    let mut session = object(Box::new(backend));
    let start = clock.now_ms();
    press(&mut session, "enter");
    let waited = clock.now_ms() - start;
    assert!((2_000..3_500).contains(&waited), "{waited}");
}

#[test]
fn other_keys_and_other_fields_are_reported_as_plain_keys() {
    let mut in_page = browser(json!([]));
    in_page["ax"]["101"]["children"][0]["focused"] = json!(false);
    in_page["ax"]["101"]["children"][1]["children"][0]["focused"] = json!(true);
    let mut no_page = browser(json!([]));
    no_page["ax"]["101"]["children"]
        .as_array_mut()
        .expect("children")
        .pop();
    let cases = [
        ("tab", browser(json!([]))),
        ("cmd+enter", browser(json!([]))),
        ("enter", in_page),
        ("enter", no_page),
    ];
    for (chord, scenario) in cases {
        let run = Run::new();
        let mut session = opened(&run, &scenario);
        let report = press(&mut session, chord);
        assert_eq!(report.effect(), Effect::Unverifiable, "{chord}");
        assert_eq!(
            report.disposition().delivery(),
            Delivery::DeliveredUnverified,
            "{chord}"
        );
        assert!(!blocked(&mut session), "{chord}");
    }
}

/// A browser's start page may have no page element yet; its address field names itself.
#[test]
fn a_named_address_field_needs_no_page() {
    let mut start = browser(json!([{ "title": "New page", "after_ms": 100 }]));
    start["ax"]["101"]["children"] = json!([{ "role": "AXTextField", "focused": true, "value": "x",
        "native_id": "WEB_BROWSER_ADDRESS_AND_SEARCH_FIELD" }]);
    let run = Run::new();
    let report = press(&mut opened(&run, &start), "enter");
    assert_eq!(report.effect(), Effect::Observed);
}

/// The user's stop is answered at once, not after the time a page would get.
#[test]
fn a_stop_in_the_middle_of_the_text_does_not_wait_for_a_page() {
    let mut scenario = browser(json!([]));
    scenario["typing_unit_ms"] = json!(10);
    scenario["user_input_timeline"] = json!([{ "t_ms": 45, "pid": 4242, "kind": "key" }]);
    let run = Run::new();
    let backend = run.fake_of(&scenario.to_string(), Persona::host());
    let clock = backend.clock();
    let mut session = object(Box::new(backend));
    let start = clock.now_ms();
    session
        .type_text(params(json!({ "target": "101", "text": "example.org\n" })))
        .expect_err("the user stepped in");
    let waited = clock.now_ms() - start;
    assert!(waited < 1_000, "{waited}");
}

#[test]
fn text_that_ends_with_a_newline_is_a_return_too() {
    let run = Run::new();
    let mut session = opened(&run, &browser(json!([])));
    let typed = session
        .type_text(params(json!({ "target": "101", "text": "example.org\n" })))
        .expect("sent");
    assert_eq!(typed.0.expect("report").effect(), Effect::SuspectedNoop);
}

#[test]
fn a_chord_presses_its_modifiers_around_the_key() {
    let run = Run::new();
    let mut session = opened(&run, &browser(json!([])));
    press(&mut session, "Shift+Return");
    let keys: Vec<String> = run
        .sink
        .lines()
        .iter()
        .filter_map(|line| line.split_once(" key ").map(|(_, key)| key.to_owned()))
        .collect();
    assert_eq!(
        keys,
        [
            r#""shift" down=true"#,
            r#""enter" down=true"#,
            r#""enter" down=false"#,
            r#""shift" down=false"#
        ]
    );
    for chord in ["", "shift", "a+b"] {
        let refused = session
            .press_key(params(json!({ "target": "101", "chord": chord })))
            .expect_err("no such chord");
        assert_eq!(wire(&refused).0, "InvalidTarget", "{chord}");
        session
            .observe(params(json!({ "target": "101" })))
            .expect("read");
    }
    assert_eq!(run.sink.len(), 4);
}
