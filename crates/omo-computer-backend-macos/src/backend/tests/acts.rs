//! Accessibility writes through a session over the assembled backend.

use omo_computer_core::ax::AxActor;
use omo_computer_core::backend::Backend;
use omo_computer_core::error::Reason;
use omo_computer_core::listing::Placement;
use omo_computer_core::report::{ActionReport, Disposition, Effect};
use omo_computer_session::{Refused, Session};
use serde_json::json;
use tempfile::TempDir;

use super::kit::{assembled, Fake, Mac, WINDOW};
use super::stop::{engine_on, params};
use crate::ax::seam::{Attributes, Element};
use crate::ax::tests::kit::{node, FakeAx, Takes};
use crate::backend::Pieces;

const SAVE: Element = 101;
const FIELD: Element = 102;
const POPUP: Element = 103;
const BLUE: Element = 201;

pub(super) fn named(role: &str, title: &str, value: Option<&str>) -> Attributes {
    Attributes {
        title: Some(title.to_owned()),
        value: value.map(str::to_owned),
        ..node(role)
    }
}

/// The window has a button, a text field and a popup button.
fn form(ax: &mut FakeAx) {
    ax.add(100, node("AXWindow"), vec![SAVE, FIELD, POPUP]);
    ax.add(SAVE, named("AXButton", "Save", None), Vec::new());
    ax.add(FIELD, named("AXTextField", "Amount", Some("1")), Vec::new());
    ax.option(BLUE, "Blue");
    ax.option(BLUE + 1, "Red");
    ax.add(104, node("AXMenu"), vec![BLUE, BLUE + 1]);
    ax.popup(POPUP, vec![104], Takes::Now);
}

pub(super) fn working(change: impl FnOnce(&Mac, &mut Pieces<Fake>)) -> (Session, Mac, TempDir) {
    let home = tempfile::tempdir().expect("home");
    let (mut session, mac) = engine_on(json!({ "stopHotkey": null }), &home, change);
    session.stop_path_start(params(json!({})));
    (session, mac, home)
}

fn tree(session: &mut Session) -> String {
    let read = session.observe(params(json!({ "target": WINDOW.to_string() })));
    read.expect("observed").tree.expect("a tree")
}

/// The ref of the line that holds `label`.
fn reference(session: &mut Session, label: &str) -> String {
    let tree = tree(session);
    let line = tree.lines().find(|line| line.contains(label));
    let line = line.unwrap_or_else(|| panic!("no {label} in {tree}"));
    let (_, rest) = line.split_once("[ref=").expect("a ref");
    rest.split_once(']').expect("closed").0.to_owned()
}

fn set(session: &mut Session, label: &str, value: &str) -> Result<ActionReport, Refused> {
    let reference = reference(session, label);
    let set = session.set_value(params(json!({ "ref": reference, "value": value })));
    set.map(|reply| reply.0.expect("a report"))
}

fn press(session: &mut Session, label: &str) -> Result<ActionReport, Refused> {
    let reference = reference(session, label);
    let done = session.perform_action(params(json!({ "ref": reference, "action": "press" })));
    done.map(|reply| reply.0.expect("a report"))
}

pub(super) fn why(refused: &Refused) -> (&'static str, Option<Reason>) {
    (refused.refusal.code.wire(), refused.refusal.reason)
}

#[test]
fn a_value_is_written_and_the_session_reads_what_the_control_shows() {
    let confirmed = (Effect::Confirmed, Disposition::DELIVERED_VERIFIED);
    for is_unanswered in [false, true] {
        let (mut session, _mac, _home) = working(|_, parts| {
            form(&mut parts.ax);
            if is_unanswered {
                parts.ax.unanswered.push(FIELD);
            }
        });
        let report = set(&mut session, "Amount", "1234").expect("written");
        assert_eq!((report.effect(), report.disposition()), confirmed);
        assert!(tree(&mut session).contains("1234"));
    }
}

#[test]
fn a_popup_takes_the_option_of_that_title_and_nothing_else() {
    let (mut session, _mac, _home) = working(|_, parts| form(&mut parts.ax));
    let report = set(&mut session, "before", "Red").expect("chosen");
    assert_eq!(report.effect(), Effect::Confirmed);
    let refused = set(&mut session, "Red", "Green").expect_err("no such option");
    assert_eq!(why(&refused), ("InvalidTarget", None));

    let (mut session, _mac, _home) = working(|_, parts| {
        form(&mut parts.ax);
        parts.ax.unanswered.push(BLUE);
    });
    let report = set(&mut session, "before", "Blue").expect("the popup decides");
    assert_eq!(report.effect(), Effect::Confirmed);

    let (mut session, _mac, _home) = working(|_, parts| {
        form(&mut parts.ax);
        parts.ax.popup(POPUP, vec![104], Takes::Never);
    });
    let report = set(&mut session, "before", "Red").expect("pressed");
    assert_eq!(
        (report.effect(), report.disposition()),
        (Effect::Unverifiable, Disposition::UNCERTAIN_UNSAFE),
        "the option was pressed and the popup never showed it"
    );
}

#[test]
fn an_action_is_performed_on_the_element_and_an_unanswered_one_is_unconfirmed() {
    let (mut session, _mac, _home) = working(|_, parts| form(&mut parts.ax));
    let report = press(&mut session, "Blue").expect("pressed");
    assert_eq!(report.effect(), Effect::Unverifiable);
    assert!(!tree(&mut session).contains("before"), "the popup took it");

    let (mut session, _mac, _home) = working(|_, parts| {
        form(&mut parts.ax);
        parts.ax.unanswered.push(SAVE);
    });
    let refused = press(&mut session, "Save").expect_err("no answer");
    assert_eq!(why(&refused), ("AxUnconfirmed", None));

    let (mut backend, _guard, _mac) = assembled(Placement::Current);
    let root = backend.ax_reader().expect("a reader").root("0");
    root.expect_err("no such window");
    let actor: &mut dyn AxActor = backend.ax_actor().expect("an actor");
    let gone = omo_computer_core::ax::AxHandle(77);
    let stale = actor.set_value(gone, "x").expect_err("no such element");
    assert_eq!(stale.code.wire(), "StaleRef");
}
